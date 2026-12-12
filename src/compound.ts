import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Compound v3: each market (a "Comet") in data/protocols.json. One row a market: what's lent, what's put up as
 * collateral, what's borrowed. A market's coins are read once an hour.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function baseToken() view returns (address)",
  "function numAssets() view returns (uint8)",
  "function getAssetInfo(uint8) view returns ((uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCF, uint64 liquidateCF, uint64 liquidationFactor, uint128 supplyCap))",
  "function balanceOf(address) view returns (uint256)",
  "function borrowBalanceOf(address) view returns (uint256)",
  "function collateralBalanceOf(address, address) view returns (uint128)",
]);
type Setup = { at: number; base: A; assets: A[] };
const setups = new Map<string, Setup>();

async function setup(c: ChainCfg, comet: A): Promise<Setup> {
  const k = `${c.id}:${comet}`;
  const hit = setups.get(k);
  if (hit && Date.now() - hit.at < 3600_000) return hit;
  const [base, n] = await Promise.all([c.client.readContract({ address: comet, abi, functionName: "baseToken" }), c.client.readContract({ address: comet, abi, functionName: "numAssets" })]);
  const infos = await c.client.multicall({ contracts: Array.from({ length: n }, (_, i) => ({ address: comet, abi, functionName: "getAssetInfo", args: [i] }) as const), allowFailure: false });
  const s = { at: Date.now(), base, assets: infos.map(x => x.asset) };
  setups.set(k, s);
  return s;
}

export async function compound(c: ChainCfg, wallet: A): Promise<Found[]> {
  const found = await Promise.all(
    (c.comets ?? []).map(async (comet): Promise<Found | null> => {
      const s = await setup(c, comet);
      const calls: any[] = [
        { address: comet, abi, functionName: "balanceOf", args: [wallet] },
        { address: comet, abi, functionName: "borrowBalanceOf", args: [wallet] },
        ...s.assets.map(a => ({ address: comet, abi, functionName: "collateralBalanceOf", args: [wallet, a] })),
      ];
      const r = (await c.client.multicall({ contracts: calls, allowFailure: false })) as bigint[];
      const held: { token: A; type: Part["type"]; v: bigint }[] = [];
      if (r[0] > 0n) held.push({ token: s.base, type: "deposit", v: r[0] });
      if (r[1] > 0n) held.push({ token: s.base, type: "loan", v: r[1] });
      s.assets.forEach((a, i) => r[i + 2] > 0n && held.push({ token: a, type: "deposit", v: r[i + 2] }));
      if (!held.length) return null;
      const toks = [...new Set(held.map(h => h.token))];
      const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
      return {
        id: `compound:${c.id}:${comet.toLowerCase()}`,
        chainId: c.id,
        name: `Compound V3 ${mt.get(s.base.toLowerCase())?.symbol ?? ""} Market`.replace("  ", " "),
        protocol: "Compound V3",
        parts: held.flatMap(h => {
          const t = mt.get(h.token.toLowerCase());
          if (!t) return [];
          const amount = units(h.v, t.decimals);
          return [{ type: h.type, token: h.token, symbol: t.symbol, amount, usd: amount * (px.get(h.token.toLowerCase()) ?? 0) }];
        }),
        receipts: [comet],
        url: "https://app.compound.finance",
      };
    }),
  );
  return found.filter(f => f !== null);
}
