import { keccak256, parseAbi, toHex } from "viem";
import { logs, type ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Interfold node bonds. A node runs under its own key (the "operator"); the FOLD bonded for it and its tickets are
 * written under that key, and the wallet that put them up is only named as the bond's owner. So the wallet holds no
 * token and the bond is not under its address: the registry is asked how much the wallet has bonded in all, and if
 * anything, which operators named it owner (its BondOwnerSet events). One row a node: its FOLD bond, its tickets
 * (a wrapper, one for one, around the ticket coin), and what is waiting to leave.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function totalBonded(address) view returns (uint256)",
  "function bondOwnerOf(address) view returns (address)",
  "function getCiphernodeBond(address) view returns (uint256)",
  "function getTicketBalance(address) view returns (uint256)",
  "function pendingExits(address) view returns (uint256 tickets, uint256 bond)",
  "function ciphernodeBondToken() view returns (address)",
  "function ticketToken() view returns (address)",
  "function underlying() view returns (address)",
  "function decimals() view returns (uint8)",
]);
const BOND_OWNER_SET = keccak256(toHex("BondOwnerSet(address,address)"));

// the operators that ever named a wallet owner, and how far the search has got: later asks read only new blocks
const known = new Map<string, { to: bigint; ops: Set<A> }>();

export async function interfold(c: ChainCfg, wallet: A): Promise<Found[]> {
  if (!c.interfold) return [];
  return (await Promise.all([bonds(c, wallet), locks(c, wallet)])).flat();
}

/**
 * FOLD locked to vote (an Aragon vote escrow): each lock is an NFT, and the escrow lists a wallet's. One row a
 * lock. FOLD that is still vesting is not here: it sits in the wallet as plain FOLD, and the wallet's own token
 * list counts it.
 */
const escrow = parseAbi(["function token() view returns (address)", "function ownedTokens(address) view returns (uint256[])", "function locked(uint256) view returns ((uint256 amount, uint256 start))"]);
async function locks(c: ChainCfg, wallet: A): Promise<Found[]> {
  const f = c.interfold!;
  if (!f.escrow) return [];
  const [mine, leaving] = await Promise.all([c.client.readContract({ address: f.escrow, abi: escrow, functionName: "ownedTokens", args: [wallet] }), exiting(c, wallet).catch(() => [] as bigint[])]);
  const ids = [...mine, ...leaving];
  if (!ids.length) return [];
  const [token, held] = await Promise.all([
    c.client.readContract({ address: f.escrow, abi: escrow, functionName: "token" }),
    c.client.multicall({ contracts: ids.map(id => ({ address: f.escrow!, abi: escrow, functionName: "locked", args: [id] }) as const), allowFailure: false }),
  ]);
  const [mt, px] = await Promise.all([meta(c, [token]), prices(c, [token])]);
  const m = mt.get(token.toLowerCase());
  if (!m) return [];
  return ids.flatMap((id, i) => {
    const amount = units(held[i].amount, m.decimals);
    return amount > 0 ? [{ id: `interfold-lock:${c.id}:${id}`, chainId: c.id, name: `${i < mine.length ? "Locked" : "Leaving"} ${m.symbol} #${id}`, protocol: "Interfold", parts: [{ type: "staked" as const, token, symbol: m.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }], receipts: [], url: f.vote ?? f.url }] : [];
  });
}

/**
 * Locks on their way out. Asking to withdraw hands the lock's NFT to the escrow, so the escrow no longer lists it
 * for the wallet; the exit queue still names the wallet as the one who gets the FOLD when the wait is over. Which
 * locks: the NFTs the wallet ever sent to the escrow (searched once, then only new blocks).
 */
const queueAbi = parseAbi(["function lockNFT() view returns (address)", "function queue() view returns (address)", "function ticketHolder(uint256) view returns (address)"]);
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));
const left = new Map<string, { to: bigint; ids: Set<bigint> }>();
async function exiting(c: ChainCfg, wallet: A): Promise<bigint[]> {
  const f = c.interfold!, k = `${c.id}:${wallet.toLowerCase()}`;
  const [nft, queue, head] = await Promise.all([
    c.client.readContract({ address: f.escrow!, abi: queueAbi, functionName: "lockNFT" }),
    c.client.readContract({ address: f.escrow!, abi: queueAbi, functionName: "queue" }),
    c.client.getBlockNumber(),
  ]);
  const seen = left.get(k) ?? { to: BigInt(f.from) - 1n, ids: new Set<bigint>() };
  if (head > seen.to) {
    const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
    for (const l of await logs(c, { address: nft, topics: [TRANSFER, word(wallet), word(f.escrow!)] }, seen.to + 1n, head)) seen.ids.add(BigInt(l.topics[3]));
    seen.to = head;
    left.set(k, seen);
  }
  const ids = [...seen.ids];
  if (!ids.length) return [];
  const holders = await c.client.multicall({ contracts: ids.map(id => ({ address: queue, abi: queueAbi, functionName: "ticketHolder", args: [id] }) as const) });
  return ids.filter((_, i) => holders[i].status === "success" && String(holders[i].result).toLowerCase() === wallet.toLowerCase());
}

async function bonds(c: ChainCfg, wallet: A): Promise<Found[]> {
  const f = c.interfold!;
  const k = `${c.id}:${wallet.toLowerCase()}`;
  const total = await c.client.readContract({ address: f.registry, abi, functionName: "totalBonded", args: [wallet] });
  if (total === 0n && !known.get(k)?.ops.size) return [];
  const seen = known.get(k) ?? { to: BigInt(f.from) - 1n, ops: new Set<A>() };
  const head = await c.client.getBlockNumber();
  if (head > seen.to) {
    const got = await logs(c, { address: f.registry, topics: [BOND_OWNER_SET, null, `0x${wallet.slice(2).toLowerCase().padStart(64, "0")}`] }, seen.to + 1n, head);
    for (const l of got) seen.ops.add(`0x${l.topics[1].slice(26)}` as A);
    seen.to = head;
    known.set(k, seen);
  }
  const ops = [...seen.ops];
  if (!ops.length) return [];
  const [bondToken, ticketToken] = await Promise.all([
    c.client.readContract({ address: f.registry, abi, functionName: "ciphernodeBondToken" }),
    c.client.readContract({ address: f.registry, abi, functionName: "ticketToken" }),
  ]);
  const [coin, ticketDecimals] = await Promise.all([
    c.client.readContract({ address: ticketToken, abi, functionName: "underlying" }),
    c.client.readContract({ address: ticketToken, abi, functionName: "decimals" }),
  ]);
  const r = await c.client.multicall({
    contracts: ops.flatMap(o => [
      { address: f.registry, abi, functionName: "bondOwnerOf", args: [o] },
      { address: f.registry, abi, functionName: "getCiphernodeBond", args: [o] },
      { address: f.registry, abi, functionName: "getTicketBalance", args: [o] },
      { address: f.registry, abi, functionName: "pendingExits", args: [o] },
    ] as const),
    allowFailure: false,
  });
  const [mt, px] = await Promise.all([meta(c, [bondToken, coin]), prices(c, [bondToken, coin])]);
  const mb = mt.get(bondToken.toLowerCase()), mc = mt.get(coin.toLowerCase());
  const out: Found[] = [];
  ops.forEach((o, i) => {
    const owner = r[i * 4] as A, bond = r[i * 4 + 1] as bigint, tickets = r[i * 4 + 2] as bigint, [exitTickets, exitBond] = r[i * 4 + 3] as readonly [bigint, bigint];
    if (owner.toLowerCase() !== wallet.toLowerCase()) return; // the bond has since been handed to another owner
    const part = (type: Part["type"], token: A, t: { symbol: string } | undefined, amount: number): Part[] => (amount > 0 && t ? [{ type, token, symbol: t.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }] : []);
    const parts = [
      ...part("staked", bondToken, mb, units(bond, mb?.decimals ?? 18)),
      ...part("deposit", coin, mc, units(tickets, ticketDecimals)),
      // asked to leave, waiting out the delay: still the wallet's
      ...part("staked", bondToken, mb, units(exitBond, mb?.decimals ?? 18)),
      ...part("deposit", coin, mc, units(exitTickets, ticketDecimals)),
    ];
    if (parts.length) out.push({ id: `interfold:${c.id}:${o.toLowerCase()}`, chainId: c.id, name: `Interfold node ${o.slice(0, 6)}…${o.slice(-4)}`, protocol: "Interfold", parts, receipts: [], url: f.url });
  });
  return out;
}
