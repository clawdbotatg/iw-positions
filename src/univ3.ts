import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Uniswap v3 pool positions: the NFTs the wallet holds in Uniswap's positions contract (the newest MAX_NFTS). For
 * each with money in it: the two coins it holds at the pool's price now (Uniswap's own math, below), and the fees
 * waiting, read by simulating the wallet collecting them. One row a position, as Zerion.
 */
type A = `0x${string}`;
const MAX_NFTS = Number(process.env.MAX_NFTS || 300);
const abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function tokenOfOwnerByIndex(address, uint256) view returns (uint256)",
  "function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256, uint256, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function getPool(address, address, uint24) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);
const MAX128 = 2n ** 128n - 1n;
const Q96 = 2n ** 96n;

/** Uniswap v3's TickMath.getSqrtRatioAtTick */
export function sqrtAt(tick: number): bigint {
  const t = BigInt(Math.abs(tick));
  let r = t & 1n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  const k = [
    0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n, 0xffcb9843d60f6159c9db58835c926644n,
    0xff973b41fa98c081472e6896dfb254c0n, 0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n,
    0xf987a7253ac413176f2b074cf7815e54n, 0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n, 0xd097f3bdfd2022b8845ad8f792aa5825n,
    0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n, 0x9aa508b5b7a84e1c677de54f3e99bc9n,
    0x5d6af8dedb81196699c329225ee604n, 0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
  ];
  for (let i = 0; i < k.length; i++) if (t & (1n << BigInt(i + 1))) r = (r * k[i]) >> 128n;
  if (tick > 0) r = (2n ** 256n - 1n) / r;
  return (r >> 32n) + (r % (1n << 32n) === 0n ? 0n : 1n);
}

/** the two coins a position's liquidity is, at the pool's price (LiquidityAmounts.getAmountsForLiquidity) */
export function amounts(liquidity: bigint, sqrtP: bigint, lower: number, upper: number): [bigint, bigint] {
  const a = sqrtAt(lower), b = sqrtAt(upper);
  const amt0 = (x: bigint, y: bigint) => (((liquidity << 96n) * (y - x)) / y) / x;
  const amt1 = (x: bigint, y: bigint) => (liquidity * (y - x)) / Q96;
  if (sqrtP <= a) return [amt0(a, b), 0n];
  if (sqrtP >= b) return [0n, amt1(a, b)];
  return [amt0(sqrtP, b), amt1(a, sqrtP)];
}

export async function univ3(c: ChainCfg, wallet: A): Promise<Found[]> {
  const u = c.uniV3;
  if (!u) return [];
  const n = Number(await c.client.readContract({ address: u.npm, abi, functionName: "balanceOf", args: [wallet] }));
  if (!n) return [];
  // the newest ones: a wallet's last NFTs are the ones still open
  const idx = Array.from({ length: Math.min(n, MAX_NFTS) }, (_, i) => BigInt(n - 1 - i));
  const ids = await c.client.multicall({ contracts: idx.map(i => ({ address: u.npm, abi, functionName: "tokenOfOwnerByIndex", args: [wallet, i] }) as const), allowFailure: false });
  const pos = await c.client.multicall({ contracts: ids.map(id => ({ address: u.npm, abi, functionName: "positions", args: [id] }) as const), allowFailure: false });
  const open = ids
    .map((id, i) => ({ id, token0: pos[i][2], token1: pos[i][3], fee: pos[i][4], lower: pos[i][5], upper: pos[i][6], liquidity: pos[i][7], owed0: pos[i][10], owed1: pos[i][11] }))
    .filter(p => p.liquidity > 0n || p.owed0 > 0n || p.owed1 > 0n);
  if (!open.length) return [];
  const [pools, fees] = await Promise.all([
    c.client.multicall({ contracts: open.map(p => ({ address: u.factory, abi, functionName: "getPool", args: [p.token0, p.token1, p.fee] }) as const), allowFailure: false }),
    // the fees waiting: what collecting would pay out now, asked as the wallet. A refusal: what the contract has written down
    Promise.all(
      open.map(p =>
        c.client
          .simulateContract({ address: u.npm, abi, functionName: "collect", args: [{ tokenId: p.id, recipient: wallet, amount0Max: MAX128, amount1Max: MAX128 }], account: wallet })
          .then(r => r.result as readonly [bigint, bigint], () => [p.owed0, p.owed1] as const),
      ),
    ),
  ]);
  const slots = await c.client.multicall({ contracts: pools.map(address => ({ address, abi, functionName: "slot0" }) as const) });
  const toks = [...new Set(open.flatMap(p => [p.token0, p.token1]))];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  const out: Found[] = [];
  open.forEach((p, i) => {
    const s = slots[i];
    const m0 = mt.get(p.token0.toLowerCase()), m1 = mt.get(p.token1.toLowerCase());
    if (s.status !== "success" || !m0 || !m1) return;
    // a coin with no price counts for nothing here too: its own pool's price is what a spam pool fakes
    const [a0, a1] = p.liquidity > 0n ? amounts(p.liquidity, (s.result as any)[0] as bigint, p.lower, p.upper) : [0n, 0n];
    const part = (type: Part["type"], token: A, t: { symbol: string; decimals: number }, v: bigint): Part[] => {
      if (v === 0n) return [];
      const amount = units(v, t.decimals);
      return [{ type, token, symbol: t.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }];
    };
    out.push({
      id: `uniswap-v3:${c.id}:${p.id}`,
      chainId: c.id,
      name: `${m0.symbol}/${m1.symbol} Pool ${p.fee / 10000}% #${p.id}`,
      protocol: "Uniswap V3",
      parts: [...part("deposit", p.token0, m0, a0), ...part("deposit", p.token1, m1, a1), ...part("reward", p.token0, m0, fees[i][0]), ...part("reward", p.token1, m1, fees[i][1])],
      receipts: [],
      url: `https://app.uniswap.org/positions/v3/${c.name.toLowerCase()}/${p.id}`,
    });
  });
  return out;
}
