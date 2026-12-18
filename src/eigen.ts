import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * EigenLayer restaking. A deposit gives the wallet no token: the delegation manager keeps, for each staker, a list
 * of "strategies" (one a coin) and the shares in each. A strategy says what its shares are worth in its coin. ETH
 * staked through a validator of the wallet's own (an EigenPod) is the "beacon chain ETH" strategy: one share, one
 * wei. Withdrawals asked for and still waiting are read too: the coins are the wallet's until it completes them.
 */
type A = `0x${string}`;
const BEACON = "0xbeac0eeeeeeeeeeeeeeeeeeeeeeeeeeeeeebeac0";
const abi = parseAbi([
  "function getDepositedShares(address staker) view returns (address[] strategies, uint256[] shares)",
  "function getWithdrawableShares(address staker, address[] strategies) view returns (uint256[] withdrawableShares, uint256[] depositShares)",
  "function getQueuedWithdrawals(address staker) view returns ((address staker, address delegatedTo, address withdrawer, uint256 nonce, uint32 startBlock, address[] strategies, uint256[] scaledShares)[] withdrawals, uint256[][] shares)",
  "function underlyingToken() view returns (address)",
  "function sharesToUnderlyingView(uint256) view returns (uint256)",
]);

export async function eigen(c: ChainCfg, wallet: A): Promise<Found[]> {
  const e = c.eigen;
  if (!e) return [];
  const [dep, queued] = await Promise.all([
    c.client.readContract({ address: e.delegation, abi, functionName: "getDepositedShares", args: [wallet] }),
    c.client.readContract({ address: e.delegation, abi, functionName: "getQueuedWithdrawals", args: [wallet] }).catch(() => null),
  ]);
  const rows: { strategy: A; shares: bigint; leaving: boolean }[] = [];
  if (dep[0].length) {
    // what can be taken out, which is less than what was put in once a stake has been slashed
    const w = await c.client.readContract({ address: e.delegation, abi, functionName: "getWithdrawableShares", args: [wallet, [...dep[0]]] }).catch(() => null);
    dep[0].forEach((strategy, i) => rows.push({ strategy, shares: w ? w[0][i] : dep[1][i], leaving: false }));
  }
  queued?.[0].forEach((q, i) => q.strategies.forEach((strategy, j) => rows.push({ strategy, shares: queued[1][i][j], leaving: true })));
  const live = rows.filter(r => r.shares > 0n);
  if (!live.length) return [];
  const read = await c.client.multicall({
    contracts: live.flatMap(r => [
      { address: r.strategy, abi, functionName: "underlyingToken" },
      { address: r.strategy, abi, functionName: "sharesToUnderlyingView", args: [r.shares] },
    ] as const),
  });
  const coins = live.map((r, i) => {
    if (r.strategy.toLowerCase() === BEACON) return { token: c.wrapped, amount: r.shares, eth: true };
    const t = read[i * 2], a = read[i * 2 + 1];
    return t.status === "success" && a.status === "success" ? { token: t.result as A, amount: a.result as bigint, eth: false } : null;
  });
  // a coin with no market of its own that is another, one for one (bEIGEN is what EIGEN wraps), is priced as that
  const as = (t: A) => (e.same?.[t.toLowerCase()] ?? t) as A;
  const toks = [...new Set(coins.flatMap(x => (x ? [x.token, as(x.token)] : [])))];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  const out: Found[] = [];
  live.forEach((r, i) => {
    const x = coins[i], m = x && mt.get(x.token.toLowerCase());
    if (!x || !m) return;
    const amount = units(x.amount, m.decimals), symbol = x.eth ? "ETH" : m.symbol;
    const part: Part = { type: "staked", token: x.token, symbol, amount, usd: amount * (px.get(as(x.token).toLowerCase()) ?? 0) };
    out.push({ id: `eigenlayer:${c.id}:${r.strategy.toLowerCase()}:${r.leaving ? `leaving${i}` : "staked"}`, chainId: c.id, name: `${r.leaving ? "Leaving" : "Restaked"} ${symbol}`, protocol: "EigenLayer", parts: [part], receipts: [], url: e.url });
  });
  return out;
}
