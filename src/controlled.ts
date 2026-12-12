import { parseAbi } from "viem";
import { type ChainCfg, many } from "./chains.ts";
import { history } from "./history.ts";

/**
 * The other addresses a wallet controls: contracts whose owner() is the wallet. Apps make each user a small contract
 * of their own (a position manager, an old proxy wallet) and put the user's positions in it; a reader that only
 * looks at the wallet's own address shows none of them.
 *
 * Where to look: a wallet funds what it owns, so everywhere it ever sent a token or gave an approval (its history,
 * src/history.ts) is asked owner(). At most MAX_CONTROLLED (5) a network are kept. Each is then read like the wallet.
 */
type A = `0x${string}`;
const MAX_CONTROLLED = Number(process.env.MAX_CONTROLLED || 5);
const abi = parseAbi(["function owner() view returns (address)"]);
const reg = parseAbi(["function proxies(address) view returns (address)"]);
const asked = new Map<string, boolean>();

export async function controlled(c: ChainCfg, wallet: A): Promise<A[]> {
  const me = wallet.toLowerCase();
  const sent = ((await history(c, wallet))["sent"] ?? []).filter(a => /^0x[0-9a-f]{40}$/.test(a) && a !== me && !/^0x0+$/.test(a)) as A[];
  const need = sent.filter(a => !asked.has(`${c.id}:${me}:${a}`));
  if (need.length) {
    // an address with no code, or with no owner(), doesn't answer: not one of its own
    const r = await many(c, need.map(address => ({ address, abi, functionName: "owner" })));
    need.forEach((a, i) => asked.set(`${c.id}:${me}:${a}`, String(r[i]).toLowerCase() === me));
  }
  const own = sent.filter(a => asked.get(`${c.id}:${me}:${a}`));
  // and its DSProxy, the wallet-of-its-own that Maker, Compound and others of 2018 to 2021 worked through: the
  // registry maps a wallet to it (the wallet never sent it a token, so its history doesn't name it)
  if (c.maker) {
    const p = (await c.client.readContract({ address: c.maker.proxyRegistry, abi: reg, functionName: "proxies", args: [wallet] }).catch(() => null))?.toLowerCase() as A | undefined;
    if (p && !/^0x0+$/.test(p) && !own.includes(p)) own.unshift(p);
  }
  return own.slice(0, MAX_CONTROLLED);
}
