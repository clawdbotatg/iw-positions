import { parseAbi } from "viem";
import type { AaveMarket, ChainCfg } from "./chains.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Aave v3 and its copies (Spark): every market in data/protocols.json. A market's coins and their deposit and debt
 * tokens are read once an hour; a wallet is one cheap question first (getUserAccountData: anything there at all?),
 * then its balance of each. Dollars from the market's own oracle. One row for each coin and side, as Zerion.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function getPool() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getPoolDataProvider() view returns (address)",
  "function getReservesList() view returns (address[])",
  "function getReserveTokensAddresses(address) view returns (address aToken, address stableDebt, address variableDebt)",
  "function getUserAccountData(address) view returns (uint256 collateral, uint256 debt, uint256, uint256, uint256, uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function getAssetPrice(address) view returns (uint256)",
]);
type Setup = { at: number; pool: A; oracle: A; reserves: { asset: A; a: A; debt: A[] }[] };
const setups = new Map<string, Setup>();
const ZERO = /^0x0+$/;

async function setup(c: ChainCfg, m: AaveMarket): Promise<Setup> {
  const k = `${c.id}:${m.provider}`;
  const hit = setups.get(k);
  if (hit && Date.now() - hit.at < 3600_000) return hit;
  const read = (functionName: "getPool" | "getPriceOracle" | "getPoolDataProvider") => c.client.readContract({ address: m.provider, abi, functionName });
  const [pool, oracle, data] = await Promise.all([read("getPool"), read("getPriceOracle"), read("getPoolDataProvider")]);
  const list = await c.client.readContract({ address: pool, abi, functionName: "getReservesList" });
  const toks = await c.client.multicall({ contracts: list.map(a => ({ address: data, abi, functionName: "getReserveTokensAddresses", args: [a] }) as const), allowFailure: false });
  const s: Setup = { at: Date.now(), pool, oracle, reserves: list.map((asset, i) => ({ asset, a: toks[i][0], debt: [toks[i][2], toks[i][1]].filter(x => !ZERO.test(x)) })) };
  setups.set(k, s);
  return s;
}

export async function aave(c: ChainCfg, wallet: A): Promise<Found[]> {
  const out: Found[] = [];
  await Promise.all(
    (c.aave ?? []).map(async m => {
      const s = await setup(c, m);
      const [coll, debt] = await c.client.readContract({ address: s.pool, abi, functionName: "getUserAccountData", args: [wallet] });
      // a deposit not used as collateral doesn't count there, so the balances are read anyway, unless it has
      // never been here: that is the common case, and it costs one read
      const calls = s.reserves.flatMap(r => [r.a, ...r.debt].map(address => ({ address, abi, functionName: "balanceOf", args: [wallet] }) as const));
      const bal = await c.client.multicall({ contracts: calls, allowFailure: false });
      if (coll === 0n && debt === 0n && bal.every(b => b === 0n)) return;
      let i = 0;
      const held: { asset: A; receipt: A; type: Part["type"]; v: bigint }[] = [];
      for (const r of s.reserves) {
        const a = bal[i++];
        if (a > 0n) held.push({ asset: r.asset, receipt: r.a, type: "deposit", v: a });
        for (const d of r.debt) {
          const v = bal[i++];
          if (v > 0n) held.push({ asset: r.asset, receipt: d, type: "loan", v });
        }
      }
      if (!held.length) return;
      const assets = [...new Set(held.map(h => h.asset))];
      const [mt, px] = await Promise.all([
        meta(c, assets),
        c.client.multicall({ contracts: assets.map(a => ({ address: s.oracle, abi, functionName: "getAssetPrice", args: [a] }) as const) }),
      ]);
      const price = new Map(assets.map((a, k) => [a, px[k].status === "success" ? Number(px[k].result) / 1e8 : 0]));
      for (const h of held) {
        const t = mt.get(h.asset.toLowerCase());
        if (!t) continue;
        const amount = units(h.v, t.decimals);
        out.push({
          id: `aave:${c.id}:${s.pool.toLowerCase()}:${h.asset.toLowerCase()}:${h.type}`,
          chainId: c.id,
          name: `${m.name}${m.market ? ` ${m.market}` : ""} Lending`,
          protocol: m.name,
          parts: [{ type: h.type, token: h.asset, symbol: t.symbol, amount, usd: amount * (price.get(h.asset) ?? 0) }],
          receipts: [h.receipt],
          url: m.url,
        });
      }
    }),
  );
  return out;
}
