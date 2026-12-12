import { readFileSync } from "node:fs";
import { createPublicClient, http, type PublicClient } from "viem";

/**
 * The networks this service reads: every one with an RPC_URL_<chainId> (your node) that data/protocols.json knows.
 * That file says where each protocol lives on each network.
 */
type A = `0x${string}`;
export type AaveMarket = { name: string; market?: string; provider: A; url: string };
/** A Slipstream positions contract (Aerodrome, Velodrome): its NFTs are pool positions; from: its first block. */
export type Slipstream = { protocol: string; npm: A; from: number; url: string };
export type ChainCfg = {
  id: number;
  name: string;
  usdc: A;
  wrapped: A;
  aave?: AaveMarket[];
  comets?: A[];
  morpho?: { blue: A; factories: A[]; from: number };
  uniV3?: { npm: A; factory: A };
  rpc: string;
  client: PublicClient;
  slipstream?: Slipstream[];
  own: boolean; // a node on this computer or your home network: no one's limits to keep to
  span?: bigint; // the most blocks one log search may cover, once the node has said
};

const all = JSON.parse(readFileSync(new URL("../data/protocols.json", import.meta.url), "utf8")) as Record<string, Omit<ChainCfg, "id" | "rpc" | "client" | "own">>;

export const NETWORKS = Object.keys(all).map(Number);

export function chains(env: Record<string, string | undefined> = process.env): ChainCfg[] {
  const out: ChainCfg[] = [];
  for (const [id, c] of Object.entries(all)) {
    const rpc = env[`RPC_URL_${id}`];
    if (!rpc) continue;
    // reads asked for together go out together: one multicall, a few requests
    const client = createPublicClient({
      chain: {
        id: Number(id),
        name: c.name,
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [rpc] } },
        contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
      },
      transport: http(rpc, { batch: { batchSize: 50, wait: 10 }, timeout: 30_000, retryCount: 2 }),
      batch: { multicall: { batchSize: 100_000, wait: 10 } },
    }) as PublicClient;
    const own = /^https?:\/\/(127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)[:/]/.test(rpc);
    out.push({ ...c, id: Number(id), rpc, client, own });
  }
  return out;
}

/**
 * Logs over [from, to], in pieces the node takes: all at once first; a node that says its limit ("max block range
 * 10000") is kept to it; any other refusal halves the piece. Once the limit is known the pieces go out several at a
 * time (8 to a node of your own, 3 to anyone else's), in block order; `reached` hears how far it has got, so a long
 * search can be picked up where it stopped.
 */
export type Log = { address: A; topics: string[]; data: string; blockNumber: string };
export async function logs(c: ChainCfg, filter: { address?: A | A[]; topics: (string | string[] | null)[] }, from: bigint, to: bigint, reached?: (block: bigint, found: Log[]) => void) {
  const out: Log[] = [];
  const one = (a: bigint, b: bigint) => c.client.request({ method: "eth_getLogs", params: [{ ...filter, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` } as any] }) as Promise<Log[]>;
  for (let at = from; at <= to; ) {
    const step = c.span ?? to - at + 1n;
    const ranges: [bigint, bigint][] = [];
    for (let a = at; a <= to && ranges.length < (c.span ? (c.own ? 8 : 3) : 1); a += step) ranges.push([a, a + step - 1n > to ? to : a + step - 1n]);
    try {
      const got = (await Promise.all(ranges.map(([a, b]) => one(a, b)))).flat();
      out.push(...got);
      at = ranges[ranges.length - 1][1] + 1n;
      reached?.(at - 1n, got);
    } catch (e: any) {
      const msg = String(e?.details || e?.shortMessage || e?.message || e);
      const m = /block range (?:of |is |limit |exceeded |)?(\d{3,})|range (\d{3,}) block|up to a (\d{3,}) block range|(\d{3,}) blocks? range/i.exec(msg);
      const said = m ? BigInt(m[1] ?? m[2] ?? m[3] ?? m[4]) : 0n;
      if (said && said < step) c.span = said;
      else if (step > 2000n) c.span = step / 2n;
      else throw new Error(`${c.name}: the node refused a log search: ${msg.slice(0, 160)}`);
    }
  }
  return out;
}
