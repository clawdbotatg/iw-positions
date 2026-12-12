import { pad, toEventSelector } from "viem";
import { type ChainCfg, type Log, logs } from "./chains.ts";
import { keep, seen } from "./state.ts";

/**
 * A wallet's history, searched for the things no contract will list for it:
 *   morpho.market   the Morpho Blue markets it supplied to, put collateral in or borrowed from
 *   vault           every contract it made an ERC-4626 Deposit into (Morpho's factory then says which are its vaults)
 *   got             every token that was ever sent to it: what it may still hold (src/held.ts)
 *   sent            everywhere it sent a token or NFT, and everyone it approved: among them are the contracts it
 *                   owns (src/controlled.ts). Searched from the wallet's first block, not the chain's.
 *
 * Each is an event with the wallet in one of its indexed places. The searches that have the wallet in the same
 * place go out as ONE log search (a node of your own takes 10,000 blocks a request: a whole chain is thousands of
 * requests, so they are not asked three times over). Searched once from each contract's first block, then only the
 * new blocks; how far it has got is kept as it goes (src/state.ts), so a search that was cut off carries on.
 */
type A = `0x${string}`;
type Want = { key: string; topic0: string[]; place: 1 | 2 | 3; address?: A; from: number; take: "address" | "a1" | 1 | 2 | 3 }; // a1: place 1 read as an address

const SUPPLY = toEventSelector("Supply(bytes32,address,address,uint256,uint256)");
const COLLATERAL = toEventSelector("SupplyCollateral(bytes32,address,address,uint256)");
const BORROW = toEventSelector("Borrow(bytes32,address,address,address,uint256,uint256)");
const DEPOSIT = toEventSelector("Deposit(address,address,uint256,uint256)");
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const FLOW = toEventSelector("FlowUpdated(address,address,address,int96,int256,int256,bytes)");
const APPROVAL =toEventSelector("Approval(address,address,uint256)");

function wants(c: ChainCfg, born: number): Want[] {
  const w: Want[] = [
    { key: "sent", topic0: [TRANSFER, APPROVAL], place: 1, from: born, take: 2 },
    { key: "got", topic0: [TRANSFER], place: 2, from: born, take: "address" },
    // money streamed to it (Superfluid) arrives with no Transfer: the stream's start names the token
    { key: "got", topic0: [FLOW], place: 3, from: born, take: "a1" },
  ];
  if (c.morpho) {
    const blue = c.morpho.blue.toLowerCase() as A, from = c.morpho.from;
    w.push({ key: "morpho.market", topic0: [SUPPLY, COLLATERAL], place: 3, address: blue, from, take: 1 });
    w.push({ key: "morpho.market", topic0: [BORROW], place: 2, address: blue, from, take: 1 });
    w.push({ key: "vault", topic0: [DEPOSIT], place: 2, from, take: "address" });
  }
  return w;
}

const running = new Map<string, Promise<Record<string, string[]>>>();

/** The wallet's first block: where it first had a nonce or code (a binary search; a node without old state: 0). */
async function firstBlock(c: ChainCfg, wallet: A, head: bigint): Promise<number> {
  const live = async (n: bigint) => (await c.client.getTransactionCount({ address: wallet, blockNumber: n })) > 0 || ((await c.client.getCode({ address: wallet, blockNumber: n })) ?? "0x") !== "0x";
  try {
    if (!(await live(head))) return Number(head);
    let lo = 0n, hi = head;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (await live(mid)) hi = mid;
      else lo = mid + 1n;
    }
    return Number(lo);
  } catch {
    return 0;
  }
}

/** What the wallet's history holds on this network, by name (addresses lowercase, 20 bytes; market ids as they are). */
export function history(c: ChainCfg, wallet: A): Promise<Record<string, string[]>> {
  const k = `${c.id}:${wallet.toLowerCase()}`;
  let p = running.get(k);
  if (!p)
    running.set(
      k,
      (p = (async () => {
        const head = await c.client.getBlockNumber();
        const sig = "3:" +wants(c, 0).map(w => `${w.key}@${w.place}`).join(",");
        const st = seen(k, sig);
        if (!st.found["born"]) st.found["born"] = [String(await firstBlock(c, wallet, head))];
        const ws = wants(c, Number(st.found["born"][0]));
        const found = new Map(Object.entries(st.found).map(([key, v]) => [key, new Set(v)]));
        const me = pad(wallet).toLowerCase();
        const minted = new Set([...(found.get("minted") ?? [])].map(x => x.split(":")[0]));
        const save = () => keep(k, { ...st, found: Object.fromEntries([...found].map(([key, v]) => [key, [...v]])) });
        await Promise.all(
          ([1, 2, 3] as const).map(async place => {
            const g = ws.filter(w => w.place === place);
            if (!g.length) return;
            const from = BigInt(Math.max((st.to[place] ?? -1) + 1, Math.min(...g.map(w => w.from))));
            if (from > head) return;
            const topics: (string | string[] | null)[] = [[...new Set(g.flatMap(w => w.topic0))], null, null, null].slice(0, place + 1);
            topics[place] = me;
            const address = g.every(w => w.address) ? [...new Set(g.map(w => w.address!))] : undefined;
            const take = (got: Log[]) => {
              for (const l of got)
                for (const w of g) {
                  if (!w.topic0.includes(l.topics[0]) || (w.address && l.address.toLowerCase() !== w.address) || Number(l.blockNumber) < w.from) continue;
                  const v = w.take === "address" ? l.address.toLowerCase() : w.take === 1 ? l.topics[1] : w.take === "a1" ? `0x${l.topics[1]?.slice(26)}` : `0x${l.topics[w.take]?.slice(26)}`;
                  if (!found.has(w.key)) found.set(w.key, new Set());
                  found.get(w.key)!.add(v);
                  // which token it sent where ("where:token"): a staking contract is named by what was put in it
                  if (w.key === "sent" && l.topics[0] === TRANSFER && l.topics.length === 3) {
                    if (!found.has("paid")) found.set("paid", new Set());
                    found.get("paid")!.add(`${v}:${l.address.toLowerCase()}`);
                  }
                  // a token made straight to the wallet (sent from the zero address): the first such transaction
                  // is kept, so src/held.ts can ask whether the wallet itself sent it
                  if (w.key === "got" && /^0x0+$/.test(l.topics[1] ?? "") && l.transactionHash && !minted.has(v)) {
                    minted.add(v);
                    if (!found.has("minted")) found.set("minted", new Set());
                    found.get("minted")!.add(`${v}:${l.transactionHash}`);
                  }
                }
            };
            await logs(c, { ...(address ? { address } : {}), topics }, from, head, (block, got) => {
              take(got);
              st.to[place] = Number(block);
              save();
            });
          }),
        );
        save();
        return Object.fromEntries([...found].map(([key, v]) => [key, [...v]]));
      })().finally(() => running.delete(k))),
    );
  return p;
}
