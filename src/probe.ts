import { pad, parseAbi, toFunctionSelector } from "viem";
import { type ChainCfg, configured, many, raw } from "./chains.ts";
import { history, sentOf } from "./history.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";
import { explode } from "./unwrap.ts";

/**
 * Positions in contracts nobody here has heard of. A staking contract, a lock, a farm gives the wallet no token:
 * it only remembers the wallet. So every contract that ever named the wallet in an event, or that the wallet sent
 * a token to or approved (src/history.ts), is asked the questions such contracts answer: stakedBalance(wallet),
 * deposits(wallet), locked(wallet), userInfo(wallet) and the rest of ASK. A farm is asked with the pool numbers of
 * the wallet's own Deposit events.
 *
 * A number alone is not a position. It counts when:
 *   the wallet chose the contract   it really sent a token there (more than nothing: a zero transfer can be made
 *                                   in anyone's name), or an event naming it came in the wallet's own transaction,
 *                                   or the coin is one the wallet has sent out, a third of this much at least
 *   the coin is known               the contract names it (stakingToken(), token()…), or it is what the wallet sent
 *   the number is believable        the contract holds at least that much of the coin
 * No coin at all, the wallet's own transaction, and the contract holds that much ETH: it is ETH.
 * A contract that is itself a priced token the wallet holds is left to the wallet's token list.
 */
type A = `0x${string}`;
const ASK = [
  "stakedBalance", "stakedBalanceOf", "stakeOf", "getStake", "staked", "stakedAmount", "stakedOf", "getStakedBalance", "userStake", "getUserStake", "totalStakedFor", "stakes", "userStakes",
  "depositOf", "depositsOf", "deposited", "depositedBalance", "getDeposit", "getUserDeposit", "depositBalanceOf", "deposits", "userDeposits",
  "lockedBalanceOf", "lockedAmount", "lockedOf", "getLockedAmount", "lockedBalance", "locked", "lockedBalances",
  "principalOf", "principalBalanceOf", "underlyingBalanceOf", "totalBalanceOf", "totalBonded", "bonded", "bondOf",
  "getCompoundedLUSDDeposit", "getCompoundedBoldDeposit", "balances", "userInfo", "users", "accounts",
];
const NAMES = ["stakingToken", "stakeToken", "staking_token", "STAKING_TOKEN", "stakedToken", "depositToken", "lockedToken", "lockToken", "token", "asset", "underlying", "want", "lpToken", "lp_token", "baseToken", "bondToken", "lusdToken", "boldToken"];
const sel = (sig: string) => toFunctionSelector(`function ${sig}`);
const ASKS = ASK.map(n => sel(`${n}(address)`));
const NAMED = NAMES.map(n => sel(`${n}()`));
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function name() view returns (string)"]);
const ADDR = /^0x0{24}[0-9a-f]{40}$/;

/** The first word of an answer, as an amount. A list (its first word is where the list starts) and a date are not one. */
function amount(r: A | undefined): bigint {
  if (!r || r.length < 66 || (r.length - 2) % 64) return 0n;
  const v = BigInt(r.slice(0, 66));
  if (r.length > 66 && (v === 32n || v === 64n || v === 96n || (v > 1_400_000_000n && v < 2_200_000_000n))) return 0n;
  return v < 1n << 128n ? v : 0n;
}
const addr = (r: A | undefined): A | undefined => (r && r.length >= 66 && ADDR.test(r.slice(0, 66)) && !/^0x0+$/.test(r.slice(0, 66)) ? (`0x${r.slice(26, 66)}` as A) : undefined);

/**
 * Locks that are NFTs (Velodrome's and Aerodrome's vote locks, and their many copies): the wallet holds an NFT of
 * the lock contract, the contract lists the wallet's (ownerToNFTokenIdList or tokenOfOwnerByIndex), and says what
 * each has locked (locked(id)) of which coin (token()). It counts when the contract holds that much of the coin.
 */
async function nftLocks(c: ChainCfg, wallet: A, cand: A[]): Promise<Found[]> {
  if (!cand.length) return [];
  const arg = pad(wallet).slice(2), n32 = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
  const lists = [sel("ownerToNFTokenIdList(address,uint256)"), sel("tokenOfOwnerByIndex(address,uint256)")];
  const one = await raw(c, cand.flatMap(to => lists.map(s => ({ to, data: `${s}${arg}${n32(0)}` as A }))));
  const have = cand.flatMap((x, i) => {
    const k = [0, 1].find(j => amount(one[i * 2 + j]) > 0n);
    return k === undefined ? [] : [{ x, list: lists[k] }];
  });
  if (!have.length) return [];
  const about = await raw(c, have.flatMap(v => [{ to: v.x, data: `${sel("balanceOf(address)")}${arg}` as A }, { to: v.x, data: sel("token()") as A }]));
  const out: Found[] = [];
  for (const [i, v] of have.entries()) {
    const count = Math.min(Number(amount(about[i * 2])), 20), coin = addr(about[i * 2 + 1]);
    if (!count || !coin) continue;
    const ids = (await raw(c, Array.from({ length: count }, (_, k) => ({ to: v.x, data: `${v.list}${arg}${n32(k)}` as A })))).map(amount).filter(id => id > 0n);
    const [locked, there, mt, px, name] = await Promise.all([
      raw(c, ids.map(id => ({ to: v.x, data: `${sel("locked(uint256)")}${n32(id)}` as A }))),
      c.wild.readContract({ address: coin, abi: erc, functionName: "balanceOf", args: [v.x] }).catch(() => 0n),
      meta(c, [coin]),
      prices(c, [coin]),
      c.wild.readContract({ address: v.x, abi: erc, functionName: "name" }).catch(() => ""),
    ]);
    const m = mt.get(coin.toLowerCase());
    if (!m) continue;
    ids.forEach((id, k) => {
      const r = locked[k], n = r && r.length >= 66 ? BigInt(r.slice(0, 66)) : 0n;
      if (n <= 0n || n >= 1n << 127n || n > there) return;
      const amt = units(n, m.decimals);
      out.push({ id: `probe-lock:${c.id}:${v.x}:${id}`, chainId: c.id, name: `Locked ${m.symbol} #${id}`, protocol: String(name || "Lock").slice(0, 40), parts: [{ type: "staked", token: coin, symbol: m.symbol, amount: amt, usd: amt * (px.get(coin.toLowerCase()) ?? 0) }], receipts: [v.x] });
    });
  }
  return out;
}

/**
 * Who to ask. Every contract that named the wallet in an event; then the ones it approved (a contract, by its
 * nature); then where it sent tokens. A wallet that has paid a hundred thousand people is not asked about each:
 * MAX_ASKED (1,500) in all, in that order.
 */
const MAX_ASKED = Number(process.env.MAX_ASKED || 1500);
function pick(h: Record<string, string[]>): A[] {
  const paidTo = new Set((h["paid"] ?? []).map(x => x.slice(0, 42)));
  const sent = h["sent"] ?? [];
  return [...new Set([...(h["named"] ?? []), ...sent.filter(x => !paidTo.has(x)), ...sent])].filter(x => /^0x[0-9a-f]{40}$/.test(x) && !/^0x0+$/.test(x)).slice(0, MAX_ASKED) as A[];
}

/** A list of numbers, as an answer gives it (where it starts, how long, the numbers). Anything else: none. */
function list(r: A | undefined): bigint[] {
  if (!r || r.length < 130 || BigInt(r.slice(0, 66)) !== 32n) return [];
  const n = Number(BigInt(`0x${r.slice(66, 130)}`));
  if (n > 200 || r.length < 130 + n * 64) return [];
  return Array.from({ length: n }, (_, i) => BigInt(`0x${r.slice(130 + i * 64, 194 + i * 64)}`));
}

/**
 * Locks kept by a lock contract (an "escrow") rather than by the NFT: the escrow lists the wallet's lock numbers
 * (ownedTokens(wallet) and the like) and says what each holds (locked(id)) of its coin (token()). Locks given out
 * by governance are found this way: the wallet never sent the coin. And a lock the wallet handed back to start a
 * withdrawal: the NFT now sits in the contract it was handed to, which still says what it holds.
 * Either counts only when the contract holds that much of the coin.
 */
const LISTS = ["ownedTokens", "tokensOfOwner", "getTokenIds", "tokenIdsOf", "ownerTokens"].map(n => sel(`${n}(address)`));
async function escrowLocks(c: ChainCfg, wallet: A, cand: A[], h: Record<string, string[]>, skip: Set<string>): Promise<Found[]> {
  const arg = pad(wallet).slice(2), n32 = (n: bigint) => n.toString(16).padStart(64, "0");
  const ids = new Map<A, { id: bigint; leaving: boolean }[]>();
  if (cand.length) {
    const r = await raw(c, cand.flatMap(to => LISTS.map(s => ({ to, data: `${s}${arg}` as A }))));
    cand.forEach((x, i) => {
      const got = LISTS.map((_, j) => list(r[i * LISTS.length + j])).find(l => l.length);
      if (got) ids.set(x, got.map(id => ({ id, leaving: false })));
    });
  }
  // NFTs handed to a contract that still holds them
  const out = (h["nftout"] ?? []).map(x => ({ nft: x.slice(0, 42) as A, to: x.slice(43, 85) as A, id: BigInt(x.slice(86)) })).filter(x => !skip.has(x.to) && x.to !== wallet.toLowerCase()).slice(-200);
  if (out.length) {
    const owners = await raw(c, out.map(x => ({ to: x.nft, data: `${sel("ownerOf(uint256)")}${n32(x.id)}` as A })));
    out.forEach((x, i) => {
      if (addr(owners[i])?.toLowerCase() !== x.to) return;
      const l = ids.get(x.to) ?? [];
      if (!l.some(v => v.id === x.id)) l.push({ id: x.id, leaving: true });
      ids.set(x.to, l);
    });
  }
  const found: Found[] = [];
  for (const [x, l] of ids) {
    const [tok, ...locked] = await raw(c, [{ to: x, data: sel("token()") as A }, ...l.map(v => ({ to: x, data: `${sel("locked(uint256)")}${n32(v.id)}` as A }))]);
    const coin = addr(tok);
    if (!coin) continue;
    const amt = l.map((_, i) => (locked[i] && locked[i]!.length >= 66 ? BigInt(locked[i]!.slice(0, 66)) : 0n)).map(v => (v < 1n << 127n ? v : 0n));
    const total = amt.reduce((s, v) => s + v, 0n);
    if (!total) continue;
    const [there, mt, px, name] = await Promise.all([
      c.wild.readContract({ address: coin, abi: erc, functionName: "balanceOf", args: [x] }).catch(() => 0n),
      meta(c, [coin]),
      prices(c, [coin]),
      c.wild.readContract({ address: x, abi: erc, functionName: "name" }).catch(() => ""),
    ]);
    const m = mt.get(coin.toLowerCase());
    if (!m || there < total) continue;
    l.forEach((v, i) => {
      if (!amt[i]) return;
      const a = units(amt[i], m.decimals);
      found.push({ id: `probe-lock:${c.id}:${x}:${v.id}`, chainId: c.id, name: `${v.leaving ? "Leaving" : "Locked"} ${m.symbol} #${v.id}`, protocol: String(name || "Lock").slice(0, 40), parts: [{ type: "staked", token: coin, symbol: m.symbol, amount: a, usd: a * (px.get(coin.toLowerCase()) ?? 0) }], receipts: [x] });
    });
  }
  return found;
}

export async function probe(c: ChainCfg, wallet: A): Promise<Found[]> {
  const skip = configured(c);
  const h = await history(c, wallet);
  const cand = [...new Set([...(h["got"] ?? []).slice(0, MAX_ASKED), ...pick(h)])].filter(x => /^0x[0-9a-f]{40}$/.test(x) && !skip.has(x) && x !== wallet.toLowerCase()) as A[];
  const [a, b, e] = await Promise.all([asked(c, wallet), nftLocks(c, wallet, cand), escrowLocks(c, wallet, cand, h, skip)]);
  // a lock both ways (an NFT lock the contract also lists) is one lock
  const seen = new Set<string>();
  return [...a, ...b, ...e].filter(f => !seen.has(f.id) && !!seen.add(f.id));
}

async function asked(c: ChainCfg, wallet: A): Promise<Found[]> {
  const h = await history(c, wallet);
  const me = wallet.toLowerCase(), arg = pad(wallet).slice(2);
  const skip = configured(c);
  const cand = pick(h).filter(a => a !== me && !skip.has(a));
  const sums = new Map((h["out"] ?? []).map(x => [x.slice(0, 85), BigInt(x.slice(86))]));
  const sentTo = (x: A) => [...sums].filter(([k, v]) => k.startsWith(x + ":") && v > 0n).map(([k, v]) => ({ token: k.slice(43) as A, sum: v }));
  const txs = (x: A) => (h["namedtx"] ?? []).filter(v => v.startsWith(x + ":")).map(v => v.slice(43) as A);
  const mine = new Map<string, Promise<boolean>>();
  // was the event that named the wallet made in a transaction the wallet itself sent (or one sent to it, a Safe)?
  const own = (x: A) => {
    if (!mine.has(x)) mine.set(x, Promise.all(txs(x).map(hash => c.wild.getTransaction({ hash }).then(t => t.from.toLowerCase() === me || t.to?.toLowerCase() === me, () => false))).then(r => r.some(Boolean)));
    return mine.get(x)!;
  };

  type Hit = { x: A; n: bigint; key: string; fn: string };
  const hits: Hit[] = [];
  if (cand.length) {
    const r = await raw(c, cand.flatMap(to => ASKS.map(s => ({ to, data: `${s}${arg}` as A }))));
    cand.forEach((x, i) => ASK.forEach((fn, j) => {
      const n = amount(r[i * ASK.length + j]);
      if (n > 0n) hits.push({ x, n, key: x, fn });
    }));
  }
  // farms: userInfo(pool number, wallet); the pool's coin is lpToken(n), or the first thing poolInfo(n) says
  const farms = (h["chef"] ?? []).map(x => ({ x: x.slice(0, 42) as A, pid: BigInt(x.slice(43)) })).filter(f => !skip.has(f.x)).slice(0, 200);
  const farmCoin = new Map<string, A>();
  if (farms.length) {
    const n32 = (n: bigint) => n.toString(16).padStart(64, "0");
    const r = await raw(c, farms.flatMap(f => [
      { to: f.x, data: `${sel("userInfo(uint256,address)")}${n32(f.pid)}${arg}` as A },
      { to: f.x, data: `${sel("lpToken(uint256)")}${n32(f.pid)}` as A },
      { to: f.x, data: `${sel("poolInfo(uint256)")}${n32(f.pid)}` as A },
    ]));
    farms.forEach((f, i) => {
      const n = amount(r[i * 3]), coin = addr(r[i * 3 + 1]) ?? addr(r[i * 3 + 2]);
      if (n > 0n && coin) {
        farmCoin.set(`${f.x}:${f.pid}`, coin);
        hits.push({ x: f.x, n, key: `${f.x}:${f.pid}`, fn: "userInfo" });
      }
    });
  }
  if (!hits.length) return [];

  const xs = [...new Set(hits.map(x => x.x))];
  const [named, mybal, names] = await Promise.all([
    raw(c, xs.flatMap(to => NAMED.map(data => ({ to, data })))),
    many(c, xs.map(address => ({ address, abi: erc, functionName: "balanceOf", args: [wallet] }))),
    many(c, xs.map(address => ({ address, abi: erc, functionName: "name" }))),
  ]);
  const out: Found[] = [];
  const done = new Set<string>();
  for (const hit of hits) {
    if (done.has(hit.key)) continue;
    const i = xs.indexOf(hit.x), x = hit.x;
    const paid = sentTo(x);
    const chose = paid.length > 0 || (await own(x));
    // the wallet holds the contract's own token, and it has a price: a coin in the wallet, counted there
    if (typeof mybal[i] === "bigint" && (mybal[i] as bigint) > 0n && !hit.fn.startsWith("locked") && ((await prices(c, [x])).get(x) ?? 0) > 0) continue;
    const says = farmCoin.get(hit.key) ?? NAMES.map((_, j) => addr(named[i * NAMES.length + j])).find(a => a && a.toLowerCase() !== x);
    const coins = [...new Set([...(says ? [says.toLowerCase() as A] : []), ...paid.map(p => p.token)])];
    let coin: A | undefined;
    if (coins.length) {
      const there = await many(c, coins.map(address => ({ address, abi: erc, functionName: "balanceOf", args: [x] })));
      // the contract must hold the coin, always: one wallet put 1,000 USDC into a contract whose owner then took it
      // all, and the contract still says 1,000. A wallet that is itself a contract sends no transactions of its own:
      // there, having parted with a third of this much of the coin, to anyone, shows it chose the place.
      coin = coins.find((t, k) => typeof there[k] === "bigint" && (there[k] as bigint) >= hit.n && (chose || (t === says?.toLowerCase() && sentOf(h, t) * 3n >= hit.n)));
    } else if ((await own(x)) && hit.n >= 10n ** 15n && (await c.wild.getBalance({ address: x })) >= hit.n) coin = c.wrapped;
    if (!coin) continue;
    const inside = await explode(c, coin, hit.n, 1);
    if (!inside.length) continue;
    const toks = [...new Set(inside.map(p => p.token))];
    const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
    const parts: Part[] = inside.flatMap(p => {
      const m = mt.get(p.token.toLowerCase());
      if (!m) return [];
      const amt = units(p.amount, m.decimals);
      return [{ type: "staked" as const, token: p.token, symbol: m.symbol, amount: amt, usd: amt * (px.get(p.token.toLowerCase()) ?? 0) }];
    });
    if (!parts.length) continue;
    done.add(hit.key);
    const title = typeof names[i] === "string" && names[i] ? String(names[i]).slice(0, 40) : `${x.slice(0, 6)}…${x.slice(-4)}`;
    // a lock's balanceOf is voting power, which runs down; locked() is the coin. "probe-lock" says so (src/positions.ts)
    out.push({ id: `${hit.fn.startsWith("locked") ? "probe-lock" : "probe"}:${c.id}:${hit.key}`, chainId: c.id, name: `${parts.map(p => p.symbol).join("/")} in ${title}`, protocol: typeof names[i] === "string" && names[i] ? String(names[i]).slice(0, 40) : "Unknown", parts, receipts: [x] });
  }
  return out;
}
