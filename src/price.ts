import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { meta } from "./tokens.ts";

/**
 * Dollar prices, from the chain. In order:
 *   1. Aave's oracle on that network (Chainlink feeds; every coin Aave lists)
 *   2. your indexer, if INDEXER_URL is set (iw-indexer's /prices: pools, vaults, bridged coins)
 *   3. the coin's deepest Uniswap v3 pool against the wrapped coin or USDC: its price there now, when that side of
 *      the pool holds $5,000 or more
 * No price: the coin counts for nothing (as in the wallet: no price, no dollars). Kept a minute.
 */
type A = `0x${string}`;
const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)", "function getPriceOracle() view returns (address)"]);
const v3 = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const KEEP_MS = 60_000;
const MIN_DEPTH = 5_000;
const cache = new Map<string, { at: number; v: number | undefined }>();
const oracles = new Map<number, A[]>();

async function aaveOracles(c: ChainCfg): Promise<A[]> {
  let o = oracles.get(c.id);
  if (!o) {
    o = await Promise.all((c.aave ?? []).map(m => c.client.readContract({ address: m.provider, abi: oracleAbi, functionName: "getPriceOracle" })));
    oracles.set(c.id, o);
  }
  return o;
}

export async function prices(c: ChainCfg, tokens: A[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const want = [...new Set(tokens.map(t => t.toLowerCase() as A))];
  let todo: A[] = [];
  for (const t of want) {
    const hit = cache.get(`${c.id}:${t}`);
    if (hit && Date.now() - hit.at < KEEP_MS) hit.v !== undefined && out.set(t, hit.v);
    else todo.push(t);
  }
  const got = (t: A, v: number) => (out.set(t, v), cache.set(`${c.id}:${t}`, { at: Date.now(), v }));

  // 1. Aave's oracles (dollars, 8 decimals); the first market that knows the coin
  const os = await aaveOracles(c);
  if (os.length && todo.length) {
    const r = await c.client.multicall({ contracts: todo.flatMap(t => os.map(address => ({ address, abi: oracleAbi, functionName: "getAssetPrice", args: [t] }) as const)) });
    todo.forEach((t, i) => {
      for (let k = 0; k < os.length; k++) {
        const x = r[i * os.length + k];
        if (x.status === "success" && (x.result as bigint) > 0n) return void got(t, Number(x.result) / 1e8);
      }
    });
    todo = todo.filter(t => !out.has(t));
  }

  // 2. your indexer
  if (process.env.INDEXER_URL && todo.length) {
    const j = await fetch(`${process.env.INDEXER_URL}/prices?chain=${c.id}&tokens=${todo.join(",")}`, { signal: AbortSignal.timeout(15_000) })
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null);
    for (const t of todo) if (Number(j?.tokens?.[t]) > 0) got(t, Number(j.tokens[t]));
    todo = todo.filter(t => !out.has(t));
  }

  // 3. its deepest Uniswap v3 pool against the wrapped coin or USDC
  if (c.uniV3 && todo.length) {
    const quotes = [c.wrapped.toLowerCase() as A, c.usdc.toLowerCase() as A];
    const qp = new Map<string, number>([[quotes[1], 1]]);
    const w = out.get(quotes[0]) ?? (todo.includes(quotes[0]) ? undefined : (await prices(c, [quotes[0]])).get(quotes[0]));
    if (w) qp.set(quotes[0], w);
    const fees = [100, 500, 3000, 10000];
    const asks = todo.filter(t => !quotes.includes(t)).flatMap(t => quotes.filter(q => qp.has(q)).flatMap(q => fees.map(fee => ({ t, q, fee }))));
    const pools = await c.client.multicall({ contracts: asks.map(x => ({ address: c.uniV3!.factory, abi: v3, functionName: "getPool", args: [x.t, x.q, x.fee] }) as const) });
    const live = asks.map((x, i) => ({ ...x, pool: pools[i].result as A | undefined })).filter(x => x.pool && !/^0x0+$/.test(x.pool));
    const m = await meta(c, [...todo, ...quotes]);
    const st = await c.client.multicall({
      contracts: live.flatMap(x => [{ address: x.pool!, abi: v3, functionName: "slot0" }, { address: x.q, abi: v3, functionName: "balanceOf", args: [x.pool!] }] as const),
    });
    const best = new Map<A, { depth: number; v: number }>();
    live.forEach((x, i) => {
      const s = st[i * 2], b = st[i * 2 + 1];
      const mt = m.get(x.t), mq = m.get(x.q);
      if (s.status !== "success" || b.status !== "success" || !mt || !mq) return;
      const depth = (Number(b.result) / 10 ** mq.decimals) * qp.get(x.q)!;
      const sq = Number((s.result as any)[0]) / 2 ** 96;
      if (!(sq > 0)) return;
      // token1 per token0, in base units; turned to whole coins, then to the quote coin per coin
      const p10 = sq * sq * 10 ** ((BigInt(x.t) < BigInt(x.q) ? mt.decimals : mq.decimals) - (BigInt(x.t) < BigInt(x.q) ? mq.decimals : mt.decimals));
      const v = (BigInt(x.t) < BigInt(x.q) ? p10 : 1 / p10) * qp.get(x.q)!;
      if (depth >= MIN_DEPTH && (!best.has(x.t) || best.get(x.t)!.depth < depth)) best.set(x.t, { depth, v });
    });
    for (const [t, b] of best) if (b.v > 0 && Number.isFinite(b.v)) got(t, b.v);
    todo = todo.filter(t => !out.has(t));
  }
  for (const t of todo) cache.set(`${c.id}:${t}`, { at: Date.now(), v: undefined });
  return out;
}
