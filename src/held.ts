import { encodeFunctionData, parseAbi } from "viem";
import { type ChainCfg, many, pool } from "./chains.ts";
import { history, sentOf } from "./history.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";
import { explode, first } from "./unwrap.ts";

/**
 * Positions with no reader of their own: any token the wallet holds that is a claim on other coins. A vault
 * share, a pool share, a staked pool share, an old Yearn or Compound token, a Superfluid token. Nothing here knows
 * a protocol: the token's shape says what is inside (src/unwrap.ts).
 *
 * Where to look: every token ever sent to the wallet, and every contract it ever sent a token to or approved (a
 * staking contract gives no token back, but answers balanceOf). Each is asked the wallet's balance.
 *
 * Anyone can make a token that says it is a claim on a million USDC and send it to you. So a claim counts only
 * when the coins are there: the contract that should hold them (the pool, the vault) holds at least this wallet's
 * share. A vault that lends the coins out doesn't hold them: it counts when the wallet itself once sent it a
 * token or approved it, or made the token in its own transaction, which no stranger can fake. Failing all that,
 * the exit is tried on the node as the wallet (`pays`): if the coins land, it counts.
 */
type A = `0x${string}`;
const abi = parseAbi(["function balanceOf(address) view returns (uint256)", "function name() view returns (string)", "function symbol() view returns (string)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"]);
const WORDS: Record<string, string> = { vault: "Vault", priced: "Vault", pair: "Pool", balancer: "Pool", curve: "Pool", same: "Staked" };

const exits = parseAbi([
  "function redeem(uint256 shares, address receiver, address owner)",
  "function withdraw(uint256 amount)",
  "function downgrade(uint256 amount)",
  "function exit()",
]);

/**
 * Does a way out pay? Each common exit call is run on the node as the wallet, in a block that is never mined
 * (eth_simulateV1), with the wallet's balance of the coin read before and after. True when one of them leaves the
 * wallet with at least 90% of the coin the token claims to be worth. No token can fake this: the coin is a real
 * one and the node moved it. A node without eth_simulateV1 answers false.
 */
async function pays(c: ChainCfg, wallet: A, t: A, amount: bigint, coin: { token: A; amount: bigint }): Promise<boolean> {
  const bal = { to: coin.token, data: encodeFunctionData({ abi, functionName: "balanceOf", args: [wallet] }) };
  const tries = [
    encodeFunctionData({ abi: exits, functionName: "redeem", args: [amount, wallet, wallet] }),
    encodeFunctionData({ abi: exits, functionName: "withdraw", args: [amount] }),
    encodeFunctionData({ abi: exits, functionName: "downgrade", args: [amount] }),
    encodeFunctionData({ abi: exits, functionName: "exit" }),
  ];
  const got = await Promise.all(
    tries.map(async data => {
      try {
        const r: any = await c.wild.request({ method: "eth_simulateV1" as any, params: [{ blockStateCalls: [{ calls: [bal, { from: wallet, to: t, data }, bal] }] }, "latest"] as any });
        const calls = r?.[0]?.calls;
        if (calls?.[1]?.status !== "0x1") return false;
        return BigInt(calls[2].returnData) - BigInt(calls[0].returnData) >= (coin.amount * 9n) / 10n;
      } catch {
        return false;
      }
    }),
  );
  return got.some(Boolean);
}

export async function held(c: ChainCfg, wallet: A): Promise<Found[]> {
  const h = await history(c, wallet);
  const me = wallet.toLowerCase();
  const sent = new Set(h["sent"] ?? []);
  // and every contract that named the wallet in an event (a rewards contract that holds a stake put in through
  // another contract: Convex): the newest 1,500 of those
  const cand = [...new Set([...(h["got"] ?? []), ...sent, ...(h["named"] ?? []).slice(-1500)])].filter(a => /^0x[0-9a-f]{40}$/.test(a) && a !== me && !/^0x0+$/.test(a)) as A[];
  if (!cand.length) return [];
  const bal = await many(c, cand.map(address => ({ address, abi, functionName: "balanceOf", args: [wallet] })));
  const have = cand.flatMap((t, i) => (typeof bal[i] === "bigint" && (bal[i] as bigint) > 0n ? [{ t, amount: bal[i] as bigint }] : []));
  const out: Found[] = [];
  // A token with no shape that the wallet once sent one other token INTO, and that holds at least as much of that
  // token as the wallet's balance: a staking token, one for one (Venice's sVVV says nothing of the VVV inside it).
  const paid = h["paid"] ?? [];
  const staked = async (t: A, amount: bigint) => {
    const into = [...new Set(paid.filter(x => x.startsWith(t.toLowerCase() + ":")).map(x => x.split(":")[1]))].filter(x => x !== t.toLowerCase()) as A[];
    if (into.length !== 1) return null;
    const [d, di, there, supply] = await many(c, [{ address: t, abi, functionName: "decimals" }, { address: into[0], abi, functionName: "decimals" }, { address: into[0], abi, functionName: "balanceOf", args: [t] }, { address: t, abi, functionName: "totalSupply" }]);
    if (d === undefined || d !== di || typeof there !== "bigint" || there < amount) return null;
    // and one for one it must be: it holds enough of the coin for EVERY holder's balance, not just this one's. A
    // token sold on a curve (Eminence, 2020) holds the coin too, but 8,500 of it is not a claim on 8,500 DAI.
    if (typeof supply !== "bigint" || there < supply) return null;
    return { kind: "same" as const, keeper: t, coins: [{ token: into[0], amount }], debt: false };
  };
  // six at a time: a wallet holds hundreds of junk tokens, and each is a request to find out it is junk
  await pool(have, 6, async ({ t, amount }) => {
      const f = (await first(c, t, amount).catch(() => null)) ?? (await staked(t, amount));
      if (!f || !f.coins.length) return;
      if (!sent.has(t.toLowerCase()) || f.debt) {
        const there = await Promise.all(f.coins.map(x => c.wild.readContract({ address: x.token, abi, functionName: "balanceOf", args: [f.keeper] }).catch(() => 0n)));
        // ETH in a Curve pool is the pool's own balance, not a token's
        const eth = f.coins.some(x => x.token.toLowerCase() === c.wrapped.toLowerCase()) ? await c.wild.getBalance({ address: f.keeper }) : 0n;
        const holds = !f.debt && f.coins.every((x, i) => there[i] >= x.amount || (x.token.toLowerCase() === c.wrapped.toLowerCase() && eth >= x.amount));
        // or the wallet made the token itself: it was minted to the wallet, or the contract named the wallet, in a
        // transaction the wallet sent
        // (a deposit through a helper contract: nothing went from the wallet to the vault, but it did ask for it)
        const txs = holds ? [] : [...(h["minted"] ?? []), ...(h["namedtx"] ?? [])].filter(x => x.startsWith(t.toLowerCase() + ":")).map(x => x.split(":")[1]);
        const asked = (await Promise.all(txs.map(hash => c.wild.getTransaction({ hash: hash as A }).then(x => x.from.toLowerCase() === me, () => false)))).some(Boolean);
        // or the way out works: the exit call, run on the node as the wallet (nothing is sent), pays the coin out
        // or the wallet has parted with that coin, a third of this much at least, to anyone (a wallet that is
        // itself a contract sends no transactions of its own; a stake put in through a helper names no one)
        const gave = !f.debt && f.coins.every(x => sentOf(h, x.token) * 3n >= x.amount);
        if (!holds && !asked && !gave && (f.debt || !(await pays(c, wallet, t, amount, f.coins[0])))) return;
      }
      const coins = (await Promise.all(f.coins.map(x => explode(c, x.token, x.amount, 1)))).flat();
      if (!coins.length) return;
      const toks = [...new Set(coins.map(x => x.token))];
      const [mt, px, nm] = await Promise.all([meta(c, toks), prices(c, toks), c.wild.multicall({ contracts: [{ address: t, abi, functionName: "name" }, { address: t, abi, functionName: "symbol" }] })]);
      const parts: Part[] = [];
      for (const x of coins) {
        const m = mt.get(x.token.toLowerCase());
        if (!m) continue;
        const amt = units(x.amount, m.decimals);
        parts.push({ type: f.debt ? "loan" : f.kind === "same" ? "staked" : "deposit", token: x.token, symbol: m.symbol, amount: amt, usd: amt * (px.get(x.token.toLowerCase()) ?? 0) });
      }
      if (!parts.length) return;
      const name = String((nm[0].status === "success" && nm[0].result) || (nm[1].status === "success" && nm[1].result) || `${parts.map(p => p.symbol).join("/")} ${WORDS[f.kind]}`).slice(0, 60);
      out.push({ id: `held:${c.id}:${t.toLowerCase()}`, chainId: c.id, name, protocol: WORDS[f.kind], parts, receipts: [t] });
  });
  return out;
}
