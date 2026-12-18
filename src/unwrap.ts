import { parseAbi } from "viem";
import { type ChainCfg, many } from "./chains.ts";

/**
 * What a token is a claim on, worked out from the token's shape and not from a list of protocols:
 *   a vault (ERC-4626)        asset(), convertToAssets
 *   a share with a price      Yearn: token(), pricePerShare. Beefy: want(), getPricePerFullShare. Compound's
 *                             first cTokens: underlying(), exchangeRateStored
 *   a two-coin pool share     token0(), token1(), getReserves (Uniswap v2 and its copies)
 *   a Balancer pool share     getPoolId(), getVault() → the vault's getPoolTokens
 *   a Curve pool share        the pool is the token, or its minter(): coins(i), balances(i)
 *   one-for-one wrappers      a staking contract, a gauge, a Superfluid token: stakingToken(), lp_token(),
 *                             getUnderlyingToken()… the same amount of what is inside
 * `explode` follows that down (4 levels at most) to plain coins: a Curve gauge → the Curve pool share → ETH and
 * stETH. A token with no shape is a plain coin and comes back as itself. A token's shape is read once and kept.
 */
type A = `0x${string}`;
export type Coin = { token: A; amount: bigint };
const abi = parseAbi([
  "function asset() view returns (address)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function token() view returns (address)",
  "function pricePerShare() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
  "function totalSupply() view returns (uint256)",
  "function getPoolId() view returns (bytes32)",
  "function getVault() view returns (address)",
  "function getActualSupply() view returns (uint256)",
  "function getPoolTokens(bytes32) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)",
  "function minter() view returns (address)",
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
  "function get_virtual_price() view returns (uint256)",
  "function stakingToken() view returns (address)",
  "function staking_token() view returns (address)",
  "function lp_token() view returns (address)",
  "function stakeToken() view returns (address)",
  "function STAKING_TOKEN() view returns (address)",
  "function getUnderlyingToken() view returns (address)",
  "function UNDERLYING_ASSET_ADDRESS() view returns (address)",
  "function name() view returns (string)",
  "function pid() view returns (uint256)",
  "function operator() view returns (address)",
  "function poolInfo(uint256) view returns (address lptoken, address token, address gauge, address crvRewards, address stash, bool shutdown)",
  "function underlying() view returns (address)",
  "function want() view returns (address)",
  "function getPricePerFullShare() view returns (uint256)",
  "function exchangeRateStored() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const ONE_FOR_ONE = ["stakingToken", "staking_token", "lp_token", "stakeToken", "STAKING_TOKEN", "getUnderlyingToken", "UNDERLYING_ASSET_ADDRESS"] as const;
const ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO = /^0x0+$/;

export type Shape =
  | { kind: "coin" }
  | { kind: "vault"; asset: A }
  | { kind: "priced"; asset: A; fn: "pricePerShare" | "getPricePerFullShare" | "exchangeRateStored"; unit: bigint }
  | { kind: "pair"; token0: A; token1: A }
  | { kind: "balancer"; vault: A; poolId: A; self: A }
  | { kind: "curve"; pool: A; coins: A[] }
  | { kind: "same"; inner: A; decimals: number; innerDecimals: number; debt?: boolean };
const shapes = new Map<string, Promise<Shape>>();

export function shape(c: ChainCfg, t: A): Promise<Shape> {
  const k = `${c.id}:${t.toLowerCase()}`;
  let p = shapes.get(k);
  if (!p) {
    p = read(c, t);
    shapes.set(k, p);
    p.catch(() => shapes.delete(k));
  }
  return p;
}

async function read(c: ChainCfg, t: A): Promise<Shape> {
  const call = (functionName: string, args: unknown[] = [], address: A = t) => ({ address, abi, functionName, args }) as any;
  const names = ["asset", "pricePerShare", "token", "decimals", "token0", "token1", "getReserves", "getPoolId", "getVault", "minter", "get_virtual_price", "want", "getPricePerFullShare", "underlying", "exchangeRateStored", "pid", "operator", ...ONE_FOR_ONE];
  // `many` knows a refused request from a token that has none of these: a refusal must not be kept as "a plain coin"
  const r = await many(c, [...names.map(n => call(n)), call("coins", [0n]), call("convertToAssets", [10n ** 18n])]);
  const get = (n: string) => r[names.indexOf(n)];
  const addr = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !ZERO.test(v) && v.toLowerCase() !== t.toLowerCase() ? (v as A) : undefined);
  const decimals = Number(get("decimals") ?? 18);
  if (addr(get("asset")) && r[names.length + 1] !== undefined) return { kind: "vault", asset: addr(get("asset"))! };
  if (addr(get("token")) && get("pricePerShare") !== undefined) return { kind: "priced", asset: addr(get("token"))!, fn: "pricePerShare", unit: 10n ** BigInt(decimals) };
  if (addr(get("want")) && get("getPricePerFullShare") !== undefined) return { kind: "priced", asset: addr(get("want"))!, fn: "getPricePerFullShare", unit: 10n ** 18n };
  if (addr(get("underlying")) && get("exchangeRateStored") !== undefined) return { kind: "priced", asset: addr(get("underlying"))!, fn: "exchangeRateStored", unit: 10n ** 18n };
  if (addr(get("token0")) && addr(get("token1")) && get("getReserves") !== undefined) return { kind: "pair", token0: addr(get("token0"))!, token1: addr(get("token1"))! };
  if (get("getPoolId") !== undefined && addr(get("getVault"))) return { kind: "balancer", vault: addr(get("getVault"))!, poolId: get("getPoolId") as A, self: t };
  // Curve: the pool is the token itself (newer pools) or the token's minter (older ones)
  const pool = get("get_virtual_price") !== undefined && r[names.length] !== undefined ? t : addr(get("minter"));
  if (pool) {
    const cs = await c.wild.multicall({ contracts: [0n, 1n, 2n, 3n].map(i => call("coins", [i], pool)) });
    const coins = cs.flatMap(x => (x.status === "success" ? [x.result as A] : []));
    if (coins.length >= 2) return { kind: "curve", pool, coins };
  }
  // Convex, Aura and their copies: a rewards contract holds the stake, and says only its pool's number and who runs
  // it (the "booster"). The booster's list says which pool share that number is, and names this contract back.
  if (get("pid") !== undefined && addr(get("operator"))) {
    const info = (await c.wild.readContract({ address: addr(get("operator"))!, abi, functionName: "poolInfo", args: [get("pid") as bigint] }).catch(() => null)) as readonly [A, A, A, A, A, boolean] | null;
    if (info && info[3].toLowerCase() === t.toLowerCase() && addr(info[0])) return { kind: "same", inner: info[0], decimals, innerDecimals: decimals };
  }
  for (const n of ONE_FOR_ONE) {
    const inner = addr(get(n));
    if (!inner) continue;
    const d = await c.wild.readContract({ address: inner, abi, functionName: "decimals" }).catch(() => null);
    if (d === null) continue;
    // an Aave-style token says what it is a claim on the same way whether it is a deposit or a debt: its name tells
    const debt = n === "UNDERLYING_ASSET_ADDRESS" && /debt/i.test(String(await c.wild.readContract({ address: t, abi, functionName: "name" }).catch(() => "")));
    return { kind: "same", inner, decimals, innerDecimals: Number(d), ...(debt ? { debt } : {}) };
  }
  return { kind: "coin" };
}

/**
 * One level down: what `amount` of `t` is a claim on, and `keeper`, the contract that should be holding it (the
 * pool, the vault). null for a plain coin. Curve's 0xEeee… for ETH comes back as the wrapped coin.
 */
export async function first(c: ChainCfg, t: A, amount: bigint): Promise<{ coins: Coin[]; keeper: A; kind: Shape["kind"]; debt?: boolean } | null> {
  const s = await shape(c, t);
  const read = (functionName: string, args: unknown[] = [], address: A = t) => c.wild.readContract({ address, abi, functionName, args } as any) as Promise<any>;
  const eth = (coins: Coin[]) => coins.map(x => (x.token.toLowerCase() === ETH ? { ...x, token: c.wrapped } : x)).filter(x => x.amount > 0n);
  switch (s.kind) {
    case "coin":
      return null;
    case "vault":
      return { kind: s.kind, keeper: t, coins: eth([{ token: s.asset, amount: await read("convertToAssets", [amount]) }]) };
    case "priced":
      return { kind: s.kind, keeper: t, coins: eth([{ token: s.asset, amount: (amount * (await read(s.fn))) / s.unit }]) };
    case "pair": {
      const [res, supply] = await Promise.all([read("getReserves"), read("totalSupply")]);
      return { kind: s.kind, keeper: t, coins: supply ? eth([{ token: s.token0, amount: (amount * res[0]) / supply }, { token: s.token1, amount: (amount * res[1]) / supply }]) : [] };
    }
    case "balancer": {
      const [pt, supply] = await Promise.all([read("getPoolTokens", [s.poolId], s.vault), read("getActualSupply").catch(() => read("totalSupply"))]);
      // a pool that holds its own share token (Balancer's "composable" pools) doesn't count it
      const inside = (pt[0] as A[]).map((token, i) => ({ token, amount: supply ? (amount * (pt[1] as bigint[])[i]) / supply : 0n })).filter(x => x.token.toLowerCase() !== s.self.toLowerCase());
      return { kind: s.kind, keeper: s.vault, coins: eth(inside) };
    }
    case "curve": {
      // A pool's own count of a coin is not the coin: the CRV/ETH pool drained in 2023 still says it has 1.5 billion
      // CRV and holds none. So each coin counts up to what the pool really holds (ETH: its own balance, or wrapped).
      const n = s.coins.length;
      const isEth = (t: A) => t.toLowerCase() === ETH || t.toLowerCase() === c.wrapped.toLowerCase();
      const [supply, ethThere, ...rest] = await Promise.all([
        read("totalSupply"),
        s.coins.some(isEth) ? c.wild.getBalance({ address: s.pool }) : 0n,
        ...s.coins.map((_, i) => read("balances", [BigInt(i)], s.pool)),
        ...s.coins.map(t => (t.toLowerCase() === ETH ? 0n : read("balanceOf", [s.pool], t).catch(() => 0n))),
      ]);
      const real = (i: number) => {
        const says = rest[i] as bigint, holds = (rest[n + i] as bigint) + (isEth(s.coins[i]) ? (ethThere as bigint) : 0n);
        return says < holds ? says : holds;
      };
      return { kind: s.kind, keeper: s.pool, coins: supply ? eth(s.coins.map((token, i) => ({ token, amount: (amount * real(i)) / supply }))) : [] };
    }
    case "same":
      return { kind: s.kind, keeper: t, debt: s.debt, coins: eth([{ token: s.inner, amount: s.innerDecimals >= s.decimals ? amount * 10n ** BigInt(s.innerDecimals - s.decimals) : amount / 10n ** BigInt(s.decimals - s.innerDecimals) }]) };
  }
}

/** All the way down (4 levels at most) to plain coins. A plain coin comes back as itself; one that fails, as nothing. */
export async function explode(c: ChainCfg, t: A, amount: bigint, depth = 0): Promise<Coin[]> {
  if (amount === 0n) return [];
  if (depth >= 4) return [{ token: t, amount }];
  try {
    const f = await first(c, t, amount);
    if (!f) return [{ token: t, amount }];
    return (await Promise.all(f.coins.map(p => explode(c, p.token, p.amount, depth + 1)))).flat();
  } catch {
    return [];
  }
}
