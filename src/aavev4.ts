import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Aave v4: money sits in hubs, and people lend and borrow through "spokes", each with its own list of reserves.
 * The spokes are the ones the hubs list (read every 6 hours; a hub also lists things that are not lending
 * spokes, which don't answer and are dropped; a spoke may use a hub not in data/protocols.json, which is then
 * read too). A wallet is asked of every reserve of every spoke what it supplied and what it owes: one request.
 * One row a coin and side, as the v3 reader.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function getAssetCount() view returns (uint256)",
  "function getSpokeCount(uint256 assetId) view returns (uint256)",
  "function getSpokeAddress(uint256 assetId, uint256 index) view returns (address)",
  "function getReserveCount() view returns (uint256)",
  "function getReserve(uint256 reserveId) view returns ((address underlying, address hub, uint16 assetId, uint8 decimals, uint24 collateralRisk, uint8 flags, uint32 dynamicConfigKey))",
  "function getUserSuppliedAssets(uint256 reserveId, address user) view returns (uint256)",
  "function getUserTotalDebt(uint256 reserveId, address user) view returns (uint256)",
]);
type Setup = { at: number; reserves: { spoke: A; id: bigint; coin: A }[] };
const setups = new Map<number, Promise<Setup>>();

function setup(c: ChainCfg): Promise<Setup> {
  const hit = setups.get(c.id);
  if (hit) return hit.then(v => (Date.now() - v.at < 6 * 3600_000 ? v : (setups.delete(c.id), setup(c))));
  const p = (async () => {
    const hubs = new Set<string>(), spokes = new Map<string, A>();
    const reserves: Setup["reserves"] = [];
    let todo = c.aaveV4!.hubs.map(h => h.toLowerCase() as A);
    while (todo.length) {
      for (const h of todo) hubs.add(h);
      const counts = await c.client.multicall({ contracts: todo.map(address => ({ address, abi, functionName: "getAssetCount" }) as const), allowFailure: false });
      const assets = todo.flatMap((hub, i) => Array.from({ length: Number(counts[i]) }, (_, a) => ({ hub, a: BigInt(a) })));
      const ns = await c.client.multicall({ contracts: assets.map(x => ({ address: x.hub, abi, functionName: "getSpokeCount", args: [x.a] }) as const), allowFailure: false });
      const at = assets.flatMap((x, i) => Array.from({ length: Number(ns[i]) }, (_, k) => ({ ...x, k: BigInt(k) })));
      const addrs = await c.client.multicall({ contracts: at.map(x => ({ address: x.hub, abi, functionName: "getSpokeAddress", args: [x.a, x.k] }) as const), allowFailure: false });
      const fresh = [...new Set(addrs.map(a => a.toLowerCase() as A))].filter(a => !spokes.has(a));
      for (const a of fresh) spokes.set(a, a);
      const rc = await c.client.multicall({ contracts: fresh.map(address => ({ address, abi, functionName: "getReserveCount" }) as const) });
      const ids = fresh.flatMap((spoke, i) => (rc[i].status === "success" ? Array.from({ length: Number(rc[i].result) }, (_, id) => ({ spoke, id: BigInt(id) })) : []));
      const rs = await c.client.multicall({ contracts: ids.map(x => ({ address: x.spoke, abi, functionName: "getReserve", args: [x.id] }) as const) });
      const next = new Set<A>();
      ids.forEach((x, i) => {
        const r = rs[i];
        if (r.status !== "success") return;
        reserves.push({ ...x, coin: r.result.underlying });
        const hub = r.result.hub.toLowerCase() as A;
        if (!hubs.has(hub)) next.add(hub);
      });
      todo = [...next];
    }
    return { at: Date.now(), reserves };
  })();
  setups.set(c.id, p);
  p.catch(() => setups.delete(c.id));
  return p;
}

export async function aaveV4(c: ChainCfg, wallet: A): Promise<Found[]> {
  if (!c.aaveV4) return [];
  const { reserves } = await setup(c);
  const r = await c.client.multicall({
    contracts: reserves.flatMap(x => [
      { address: x.spoke, abi, functionName: "getUserSuppliedAssets", args: [x.id, wallet] },
      { address: x.spoke, abi, functionName: "getUserTotalDebt", args: [x.id, wallet] },
    ] as const),
  });
  const held = reserves.flatMap((x, i) => {
    const s = r[i * 2], d = r[i * 2 + 1];
    return [
      ...(s.status === "success" && (s.result as bigint) > 0n ? [{ ...x, type: "deposit" as Part["type"], v: s.result as bigint }] : []),
      ...(d.status === "success" && (d.result as bigint) > 0n ? [{ ...x, type: "loan" as Part["type"], v: d.result as bigint }] : []),
    ];
  });
  if (!held.length) return [];
  const toks = [...new Set(held.map(h => h.coin))];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  return held.flatMap(h => {
    const t = mt.get(h.coin.toLowerCase());
    if (!t) return [];
    const amount = units(h.v, t.decimals);
    return [{
      id: `aave-v4:${c.id}:${h.spoke}:${h.id}:${h.type}`,
      chainId: c.id,
      name: "Aave V4 Lending",
      protocol: "Aave V4",
      parts: [{ type: h.type, token: h.coin, symbol: t.symbol, amount, usd: amount * (px.get(h.coin.toLowerCase()) ?? 0) }],
      receipts: [],
      url: c.aaveV4!.url,
    }];
  });
}
