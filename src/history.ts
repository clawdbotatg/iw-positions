import { pad, toEventSelector } from "viem";
import { type ChainCfg, type Log, logs } from "./chains.ts";
import { keep, seen } from "./state.ts";

/**
 * A wallet's history, searched for the things no contract will list for it:
 *   morpho.market   the Morpho Blue markets it supplied to, put collateral in or borrowed from
 *   vault           every contract it made an ERC-4626 Deposit into (Morpho's factory then says which are its vaults)
 *
 * Each is an event with the wallet in one of its indexed places. The searches that have the wallet in the same
 * place go out as ONE log search (a node of your own takes 10,000 blocks a request: a whole chain is thousands of
 * requests, so they are not asked three times over). Searched once from each contract's first block, then only the
 * new blocks; how far it has got is kept as it goes (src/state.ts), so a search that was cut off carries on.
 */
type A = `0x${string}`;
type Want = { key: string; topic0: string[]; place: 1 | 2 | 3; address?: A; from: number; take: "address" | 1 | 2 | 3 };

const SUPPLY = toEventSelector("Supply(bytes32,address,address,uint256,uint256)");
const COLLATERAL = toEventSelector("SupplyCollateral(bytes32,address,address,uint256)");
const BORROW = toEventSelector("Borrow(bytes32,address,address,address,uint256,uint256)");
const DEPOSIT = toEventSelector("Deposit(address,address,uint256,uint256)");

function wants(c: ChainCfg): Want[] {
  const w: Want[] = [];
  if (c.morpho) {
    const blue = c.morpho.blue.toLowerCase() as A, from = c.morpho.from;
    w.push({ key: "morpho.market", topic0: [SUPPLY, COLLATERAL], place: 3, address: blue, from, take: 1 });
    w.push({ key: "morpho.market", topic0: [BORROW], place: 2, address: blue, from, take: 1 });
    w.push({ key: "vault", topic0: [DEPOSIT], place: 2, from, take: "address" });
  }
  return w;
}

const running = new Map<string, Promise<Record<string, string[]>>>();

/** What the wallet's history holds on this network, by name (addresses lowercase, 20 bytes; market ids as they are). */
export function history(c: ChainCfg, wallet: A): Promise<Record<string, string[]>> {
  const k = `${c.id}:${wallet.toLowerCase()}`;
  let p = running.get(k);
  if (!p)
    running.set(
      k,
      (p = (async () => {
        const ws = wants(c);
        const st = seen(k, ws.map(w => `${w.key}@${w.place}`).join(","));
        const found = new Map(Object.entries(st.found).map(([key, v]) => [key, new Set(v)]));
        const head = await c.client.getBlockNumber();
        const me = pad(wallet).toLowerCase();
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
                  const v = w.take === "address" ? l.address.toLowerCase() : w.take === 1 ? l.topics[1] : `0x${l.topics[w.take]?.slice(26)}`;
                  if (!found.has(w.key)) found.set(w.key, new Set());
                  found.get(w.key)!.add(v);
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
