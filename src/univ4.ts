import { encodeAbiParameters, keccak256, parseAbi } from "viem";
import { type ChainCfg, logs } from "./chains.ts";
import { history } from "./history.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";
import { amounts } from "./univ3.ts";

/**
 * Uniswap v4 pool positions: the NFTs the wallet holds in v4's positions contract.
 *
 * That contract keeps no list by owner, so the NFTs are the Transfer events to the wallet (searched only when the
 * wallet's history says the contract ever sent it one; once, then the new blocks), kept if the wallet still owns
 * them and they hold money. Each is two coins at its pool's price now (v3's math), plus the fees waiting: the
 * pool's fee count inside the position's range, less the count when the position last moved.
 * A coin at the zero address is ETH itself. One row a position, as Zerion.
 */
type A = `0x${string}`;
const MAX_NFTS = Number(process.env.MAX_NFTS || 300);
const ZERO = "0x0000000000000000000000000000000000000000" as A;
const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as A;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const abi = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function getPositionLiquidity(uint256) view returns (uint128)",
  "function getPoolAndPositionInfo(uint256) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, uint256 info)",
  "function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)",
  "function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0X128, uint256 feeGrowthInside1X128)",
]);
const key = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] as const;
// the NFTs ever sent to a wallet, and how far the search has got
const known = new Map<string, { to: bigint; ids: Set<bigint> }>();
const int24 = (v: bigint) => Number(BigInt.asIntN(24, v));

export async function univ4(c: ChainCfg, wallet: A): Promise<Found[]> {
  const u = c.uniV4;
  if (!u?.posm) return [];
  const k = `${c.id}:${wallet.toLowerCase()}`;
  if (!known.has(k) && !((await history(c, wallet))["got"] ?? []).includes(u.posm.toLowerCase())) return [];
  const seen = known.get(k) ?? { to: BigInt(u.from) - 1n, ids: new Set<bigint>() };
  const head = await c.client.getBlockNumber();
  if (head > seen.to) {
    const got = await logs(c, { address: u.posm, topics: [TRANSFER, null, `0x${wallet.slice(2).toLowerCase().padStart(64, "0")}`] }, seen.to + 1n, head);
    for (const l of got) if (l.topics[3]) seen.ids.add(BigInt(l.topics[3]));
    seen.to = head;
    known.set(k, seen);
  }
  const ids = [...seen.ids].sort((a, b) => (a < b ? 1 : -1)).slice(0, MAX_NFTS);
  if (!ids.length) return [];
  const r = await c.client.multicall({
    contracts: ids.flatMap(id => [
      { address: u.posm!, abi, functionName: "ownerOf", args: [id] }, // a burned NFT has no owner: the read fails
      { address: u.posm!, abi, functionName: "getPositionLiquidity", args: [id] },
      { address: u.posm!, abi, functionName: "getPoolAndPositionInfo", args: [id] },
    ] as const),
  });
  const open = ids.flatMap((id, i) => {
    const o = r[i * 3], l = r[i * 3 + 1], p = r[i * 3 + 2];
    if (o.status !== "success" || l.status !== "success" || p.status !== "success" || String(o.result).toLowerCase() !== wallet.toLowerCase() || (l.result as bigint) === 0n) return [];
    const [pk, info] = p.result as unknown as readonly [{ currency0: A; currency1: A; fee: number; tickSpacing: number; hooks: A }, bigint];
    const pool = keccak256(encodeAbiParameters(key, [pk.currency0, pk.currency1, pk.fee, pk.tickSpacing, pk.hooks]));
    // info, from the low end: 8 bits of flags, the lower tick, the upper tick, then the pool's id
    return [{ id, liquidity: l.result as bigint, pool, c0: pk.currency0, c1: pk.currency1, fee: pk.fee, lower: int24(info >> 8n), upper: int24(info >> 32n) }];
  });
  if (!open.length) return [];
  const salt = (id: bigint) => `0x${id.toString(16).padStart(64, "0")}` as A;
  const st = await c.client.multicall({
    contracts: open.flatMap(p => [
      { address: u.stateView, abi, functionName: "getSlot0", args: [p.pool] },
      { address: u.stateView, abi, functionName: "getPositionInfo", args: [p.pool, u.posm!, p.lower, p.upper, salt(p.id)] },
      { address: u.stateView, abi, functionName: "getFeeGrowthInside", args: [p.pool, p.lower, p.upper] },
    ] as const),
  });
  const real = (t: A) => (t === ZERO ? c.wrapped : t); // ETH is priced and named by its wrapped coin
  const toks = [...new Set(open.flatMap(p => [real(p.c0), real(p.c1)]))];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  const out: Found[] = [];
  open.forEach((p, i) => {
    const s = st[i * 3], mine = st[i * 3 + 1], now = st[i * 3 + 2];
    const m0 = mt.get(real(p.c0).toLowerCase()), m1 = mt.get(real(p.c1).toLowerCase());
    if (s.status !== "success" || !m0 || !m1) return;
    const sqrtP = (s.result as readonly [bigint, number, number, number])[0];
    if (sqrtP === 0n) return;
    const [a0, a1] = amounts(p.liquidity, sqrtP, p.lower, p.upper);
    let f0 = 0n, f1 = 0n;
    if (mine.status === "success" && now.status === "success") {
      const [, last0, last1] = mine.result as readonly [bigint, bigint, bigint];
      const [g0, g1] = now.result as readonly [bigint, bigint];
      // the counts wrap around at 256 bits, as in the contract
      f0 = (BigInt.asUintN(256, g0 - last0) * p.liquidity) >> 128n;
      f1 = (BigInt.asUintN(256, g1 - last1) * p.liquidity) >> 128n;
    }
    const sym = (t: A, m: { symbol: string }) => (t === ZERO ? "ETH" : m.symbol);
    const part = (type: Part["type"], t: A, m: { symbol: string; decimals: number }, v: bigint): Part[] => {
      if (v === 0n) return [];
      const amount = units(v, m.decimals);
      return [{ type, token: t === ZERO ? ETH : t, symbol: sym(t, m), amount, usd: amount * (px.get(real(t).toLowerCase()) ?? 0) }];
    };
    out.push({
      id: `uniswap-v4:${c.id}:${p.id}`,
      chainId: c.id,
      name: `${sym(p.c0, m0)}/${sym(p.c1, m1)} Pool ${p.fee / 10000}% #${p.id}`,
      protocol: "Uniswap V4",
      parts: [...part("deposit", p.c0, m0, a0), ...part("deposit", p.c1, m1, a1), ...part("reward", p.c0, m0, f0), ...part("reward", p.c1, m1, f1)],
      receipts: [],
      url: `https://app.uniswap.org/positions/v4/${c.name.toLowerCase()}/${p.id}`,
    });
  });
  return out;
}
