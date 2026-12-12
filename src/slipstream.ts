import { parseAbi } from "viem";
import type { ChainCfg, Slipstream } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";
import { amounts } from "./univ3.ts";

/**
 * Aerodrome and Velodrome pool positions ("Slipstream": Uniswap v3's math, a tick spacing where v3 has a fee), for
 * every positions contract in data/protocols.json.
 *   held:   the NFTs the wallet holds (the newest MAX_NFTS), with the fees waiting (simulated, as Uniswap v3)
 *   staked: an NFT staked for rewards belongs to its pool's gauge, not the wallet (and often gets there through a
 *           router, so the wallet's own history doesn't name the gauge). So every gauge is asked which NFTs it
 *           holds for the wallet (stakedValues): the factory lists its pools, each pool names its gauge. That list
 *           (about 1,100 gauges on Base) is read every 6 hours; asking them all is one or two requests. The
 *           rewards waiting are read when the gauge says them the way Aerodrome's first gauges do.
 * One row a position.
 */
type A = `0x${string}`;
const MAX_NFTS = Number(process.env.MAX_NFTS || 300);
const MAX128 = 2n ** 128n - 1n;
const abi = parseAbi([
  "function factory() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function tokenOfOwnerByIndex(address, uint256) view returns (uint256)",
  "function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256, uint256, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function getPool(address, address, int24) view returns (address)",
  "function allPoolsLength() view returns (uint256)",
  "function allPools(uint256) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, bool)",
  "function gauge() view returns (address)",
  "function stakedValues(address) view returns (uint256[])",
  "function earned(address, uint256) view returns (uint256)",
  "function rewardToken() view returns (address)",
]);
type Setup = { at: number; factory: A; gauges: A[] };
const setups = new Map<string, Promise<Setup>>();
const ZERO = /^0x0+$/;

function setup(c: ChainCfg, s: Slipstream): Promise<Setup> {
  const k = `${c.id}:${s.npm}`;
  const hit = setups.get(k);
  if (hit) return hit.then(v => (Date.now() - v.at < 6 * 3600_000 ? v : (setups.delete(k), setup(c, s))));
  const p = (async () => {
    const factory = await c.client.readContract({ address: s.npm, abi, functionName: "factory" });
    const n = Number(await c.client.readContract({ address: factory, abi, functionName: "allPoolsLength" }));
    const pools = await c.client.multicall({ contracts: Array.from({ length: n }, (_, i) => ({ address: factory, abi, functionName: "allPools", args: [BigInt(i)] }) as const), allowFailure: false });
    const g = await c.client.multicall({ contracts: pools.map(address => ({ address, abi, functionName: "gauge" }) as const) });
    return { at: Date.now(), factory, gauges: g.flatMap(x => (x.status === "success" && !ZERO.test(String(x.result)) ? [x.result as A] : [])) };
  })();
  setups.set(k, p);
  p.catch(() => setups.delete(k));
  return p;
}

async function one(c: ChainCfg, s: Slipstream, wallet: A): Promise<Found[]> {
  const { factory, gauges: sentTo } = await setup(c, s);
  const n = await c.client.readContract({ address: s.npm, abi, functionName: "balanceOf", args: [wallet] });
  const idx = Array.from({ length: Math.min(Number(n), MAX_NFTS) }, (_, i) => BigInt(Number(n) - 1 - i));
  const [held, staked] = await Promise.all([
    c.client.multicall({ contracts: idx.map(i => ({ address: s.npm, abi, functionName: "tokenOfOwnerByIndex", args: [wallet, i] }) as const), allowFailure: false }),
    c.client.multicall({ contracts: sentTo.map(address => ({ address, abi, functionName: "stakedValues", args: [wallet] }) as const) }),
  ]);
  const ids: { id: bigint; gauge?: A }[] = [...held.map(id => ({ id })), ...sentTo.flatMap((gauge, i) => (staked[i].status === "success" ? (staked[i].result as bigint[]).map(id => ({ id, gauge })) : []))];
  if (!ids.length) return [];
  const pos = await c.client.multicall({ contracts: ids.map(x => ({ address: s.npm, abi, functionName: "positions", args: [x.id] }) as const), allowFailure: false });
  const open = ids
    .map((x, i) => ({ ...x, token0: pos[i][2], token1: pos[i][3], spacing: pos[i][4], lower: pos[i][5], upper: pos[i][6], liquidity: pos[i][7], owed0: pos[i][10], owed1: pos[i][11] }))
    .filter(p => p.liquidity > 0n || p.owed0 > 0n || p.owed1 > 0n);
  if (!open.length) return [];
  const pools = await c.client.multicall({ contracts: open.map(p => ({ address: factory, abi, functionName: "getPool", args: [p.token0, p.token1, p.spacing] }) as const), allowFailure: false });
  const [slots, gauges, fees, earned, rewardTokens] = await Promise.all([
    c.client.multicall({ contracts: pools.map(address => ({ address, abi, functionName: "slot0" }) as const) }),
    c.client.multicall({ contracts: pools.map(address => ({ address, abi, functionName: "gauge" }) as const) }),
    Promise.all(
      open.map(p =>
        p.gauge
          ? ([0n, 0n] as const) // a staked position's fees go to the gauge: it earns rewards
          : c.client
              .simulateContract({ address: s.npm, abi, functionName: "collect", args: [{ tokenId: p.id, recipient: wallet, amount0Max: MAX128, amount1Max: MAX128 }], account: wallet })
              .then(r => r.result as readonly [bigint, bigint], () => [p.owed0, p.owed1] as const),
      ),
    ),
    c.client.multicall({ contracts: open.map(p => ({ address: p.gauge ?? s.npm, abi, functionName: "earned", args: [wallet, p.id] }) as const) }),
    c.client.multicall({ contracts: open.map(p => ({ address: p.gauge ?? s.npm, abi, functionName: "rewardToken" }) as const) }),
  ]);
  const rewards = open.map((p, i) => (p.gauge && earned[i].status === "success" && rewardTokens[i].status === "success" ? { token: rewardTokens[i].result as A, v: earned[i].result as bigint } : null));
  const toks = [...new Set([...open.flatMap(p => [p.token0, p.token1]), ...rewards.flatMap(r => (r ? [r.token] : []))])];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  const out: Found[] = [];
  open.forEach((p, i) => {
    const sl = slots[i];
    const m0 = mt.get(p.token0.toLowerCase()), m1 = mt.get(p.token1.toLowerCase());
    if (sl.status !== "success" || !m0 || !m1) return;
    // staked: only where the position's own pool says that gauge is its gauge
    if (p.gauge && (gauges[i].status !== "success" || String(gauges[i].result).toLowerCase() !== p.gauge.toLowerCase())) return;
    const sqrtP = (sl.result as any)[0] as bigint;
    const [a0, a1] = p.liquidity > 0n ? amounts(p.liquidity, sqrtP, p.lower, p.upper) : [0n, 0n];
    // a coin with no price of its own is worth what this pool trades it at, but only in a pool with a gauge: those
    // are voted in, where anyone can make a pool for a fake coin and name its price
    const k0 = p.token0.toLowerCase(), k1 = p.token1.toLowerCase();
    const one0 = (Number(sqrtP) / 2 ** 96) ** 2 * 10 ** (m0.decimals - m1.decimals); // token1 for one token0
    if (gauges[i].status === "success" && !ZERO.test(String(gauges[i].result)) && one0 > 0 && Number.isFinite(one0)) {
      if (!px.has(k0) && px.has(k1)) px.set(k0, one0 * px.get(k1)!);
      else if (!px.has(k1) && px.has(k0)) px.set(k1, px.get(k0)! / one0);
    }
    const part = (type: Part["type"], token: A, v: bigint): Part[] => {
      const t = mt.get(token.toLowerCase());
      if (!t || v === 0n) return [];
      const amount = units(v, t.decimals);
      return [{ type, token, symbol: t.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }];
    };
    const kind: Part["type"] = p.gauge ? "staked" : "deposit";
    const r = rewards[i];
    out.push({
      id: `slipstream:${c.id}:${s.npm.toLowerCase()}:${p.id}`,
      chainId: c.id,
      name: `${m0.symbol}/${m1.symbol} Pool #${p.id}`,
      protocol: s.protocol,
      parts: [...part(kind, p.token0, a0), ...part(kind, p.token1, a1), ...part("reward", p.token0, fees[i][0]), ...part("reward", p.token1, fees[i][1]), ...(r ? part("reward", r.token, r.v) : [])],
      receipts: [],
      url: s.url,
    });
  });
  return out;
}

export async function slipstream(c: ChainCfg, wallet: A): Promise<Found[]> {
  // the gauge lists one after another: four factories' pools at once (12,000 on Base) is more than a node takes
  for (const s of c.slipstream ?? []) await setup(c, s);
  return (await Promise.all((c.slipstream ?? []).map(s => one(c, s, wallet)))).flat();
}
