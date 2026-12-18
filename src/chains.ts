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
  aaveV4?: { hubs: A[]; url: string }; // see src/aavev4.ts
  comets?: A[];
  morpho?: { blue: A; factories: A[]; from: number };
  uniV3?: { npm: A; factory: A };
  pancakeV3?: { npm: A; factory: A; chef: A }; // Uniswap v3's code; an NFT that is farming sits in "chef"
  uniV4?: { poolManager: A; stateView: A; posm?: A; from: number }; // prices (src/price.ts); posm: its positions contract (src/univ4.ts)
  interfold?: { registry: A; from: number; url: string; escrow?: A; vote?: string }; // node bonds: see src/interfold.ts
  pairs?: { factory: A; kind: "v2" | "solidly" }[]; // factories of two-coin pools, for prices (src/price.ts)
  sky?: { engine: A; url: string }; // Sky's staking engine: see src/sky.ts
  eigen?: { delegation: A; url: string; same?: Record<string, string> }; // EigenLayer's delegation manager: see src/eigen.ts
  rpc: string;
  client: PublicClient;
  wild: PublicClient; // for contracts nobody has vetted: see chains()
  slipstream?: Slipstream[];
  maker?: { proxyRegistry: A; manager: A; getCdps: A; vat: A; ilkRegistry: A; dai: A };
  own: boolean; // a node on this computer or your home network: no one's limits to keep to
  span?: bigint; // the most blocks one log search may cover, once the node has said
};

const all = JSON.parse(readFileSync(new URL("../data/protocols.json", import.meta.url), "utf8")) as Record<string, Omit<ChainCfg, "id" | "rpc" | "client" | "wild" | "own">>;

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
      transport: http(rpc, { batch: { batchSize: 50, wait: 10 }, timeout: 30_000, retryCount: 5, retryDelay: 300 }),
      batch: { multicall: { batchSize: 100_000, wait: 10 } },
    }) as PublicClient;
    // reads of contracts nobody has vetted (any token ever sent to the wallet) go out on their own, never in a
    // batch with the rest: one that burns all the gas would take the Aave and Compound reads beside it down too
    const wild = createPublicClient({ chain: client.chain, transport: http(rpc, { timeout: 30_000, retryCount: 5, retryDelay: 300 }) }) as PublicClient;
    const own = /^https?:\/\/(127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)[:/]/.test(rpc);
    out.push({ ...c, id: Number(id), rpc, client, wild, own });
  }
  return out;
}

/**
 * Logs over [from, to], in pieces the node takes: all at once first; a node that says its limit ("max block range
 * 10000") is kept to it; any other refusal halves the piece. Once the limit is known the pieces go out several at a
 * time (8 to a node of your own, 3 to anyone else's), in block order; `reached` hears how far it has got, so a long
 * search can be picked up where it stopped.
 */
/**
 * The same read asked of many contracts nobody has vetted (every token ever sent to a wallet). One of them can
 * burn all the gas and take the whole multicall down with it, so they go 150 at a time, and a group that fails is
 * cut in half until the bad one is alone: it gets `undefined`, the rest their answers.
 */
const MULTICALL = "0xcA11bde05977b3631167028862bE2a173976CA11";
const blockAbi = [{ type: "function", name: "getBlockNumber", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

/** Run `work` over `items`, `n` at a time. */
export async function pool<T>(items: T[], n: number, work: (item: T) => Promise<void>): Promise<void> {
  let at = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (at < items.length) await work(items[at++]);
  }));
}

export async function many(c: ChainCfg, calls: any[]): Promise<unknown[]> {
  const out: unknown[] = new Array(calls.length);
  const run = async (from: number, to: number): Promise<void> => {
    // viem doesn't throw when the whole multicall is refused: it marks every call failed. So a read that always
    // answers (the block number, from the multicall contract itself) goes first: if it failed, the node refused.
    const r = await c.wild.multicall({ contracts: [{ address: MULTICALL, abi: blockAbi, functionName: "getBlockNumber" }, ...calls.slice(from, to)] }).catch(() => []);
    if (r[0]?.status === "success" || to - from <= 1) {
      r.slice(1).forEach((x, i) => (out[from + i] = x.status === "success" ? x.result : undefined));
      return;
    }
    const mid = (from + to) >> 1;
    await run(from, mid);
    await run(mid, to);
  };
  // three groups at a time: thirty at once is more than a node takes
  const starts = Array.from({ length: Math.ceil(calls.length / 150) }, (_, i) => i * 150);
  await Promise.all([0, 1, 2].map(async k => {
    for (let i = k; i < starts.length; i += 3) await run(starts[i], Math.min(starts[i] + 150, calls.length));
  }));
  return out;
}

/**
 * As `many`, for calls with no ABI to go by: each is an address and its call data, and what comes back is the raw
 * answer (undefined: it refused, or there is nothing at the address). 400 at a time.
 */
const agg = [{ type: "function", name: "aggregate3", stateMutability: "view", inputs: [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }], outputs: [{ type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }] }] as const;
export async function raw(c: ChainCfg, calls: { to: A; data: A }[]): Promise<(A | undefined)[]> {
  const out: (A | undefined)[] = new Array(calls.length);
  const run = async (from: number, to: number): Promise<void> => {
    try {
      const r = await c.wild.readContract({ address: MULTICALL, abi: agg, functionName: "aggregate3", args: [calls.slice(from, to).map(x => ({ target: x.to, allowFailure: true, callData: x.data }))] });
      r.forEach((x, i) => (out[from + i] = x.success && x.returnData !== "0x" ? x.returnData : undefined));
    } catch {
      if (to - from <= 1) return;
      const mid = (from + to) >> 1;
      await run(from, mid);
      await run(mid, to);
    }
  };
  const starts = Array.from({ length: Math.ceil(calls.length / 400) }, (_, i) => i * 400);
  await pool(starts, 3, s => run(s, Math.min(s + 400, calls.length)));
  return out;
}

/** Every address data/protocols.json names for this network (lowercase): the contracts a reader here already asks. */
export function configured(c: ChainCfg): Set<string> {
  const { client, wild, ...cfg } = c;
  return new Set((JSON.stringify(cfg).match(/0x[0-9a-fA-F]{40}\b/g) ?? []).map(x => x.toLowerCase()));
}

export type Log ={ address: A; topics: string[]; data: string; blockNumber: string; transactionHash?: string };
export async function logs(c: ChainCfg, filter: { address?: A | A[]; topics: (string | string[] | null)[] }, from: bigint, to: bigint, reached?: (block: bigint, found: Log[]) => void) {
  const out: Log[] = [];
  const one = (a: bigint, b: bigint) => c.client.request({ method: "eth_getLogs", params: [{ ...filter, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` } as any] }) as Promise<Log[]>;
  // c.span is the node's own limit, once it has said it. `step` is this search's: halved when an answer is too big
  // (a busy wallet), doubled again when answers come back, so one busy stretch doesn't slow the rest.
  let step = c.span ?? to - from + 1n;
  let tired = 0;
  for (let at = from; at <= to; ) {
    if (c.span && step > c.span) step = c.span;
    const ranges: [bigint, bigint][] = [];
    for (let a = at; a <= to && ranges.length < (c.span ? (c.own ? 8 : 3) : 1); a += step) ranges.push([a, a + step - 1n > to ? to : a + step - 1n]);
    try {
      const got = (await Promise.all(ranges.map(([a, b]) => one(a, b)))).flat();
      out.push(...got);
      at = ranges[ranges.length - 1][1] + 1n;
      reached?.(at - 1n, got);
      step *= 2n;
      tired = 0;
    } catch (e: any) {
      const msg = String(e?.details || e?.shortMessage || e?.message || e);
      const m = /block range (?:of |is |limit |exceeded |)?(\d{3,})|range (\d{3,}) block|up to a (\d{3,}) block range|(\d{3,}) blocks? range/i.exec(msg);
      const said = m ? BigInt(m[1] ?? m[2] ?? m[3] ?? m[4]) : 0n;
      if (said && said < step) step = c.span = said;
      else if (/fetch failed|HTTP request failed|429|rate|capacity|timed? ?out|too many (requests|connections)/i.test(msg) && tired++ < 6) await new Promise(r => setTimeout(r, 500 * 2 ** tired));
      else if (step > 50n) step /= 2n;
      else throw new Error(`${c.name}: the node refused a log search: ${msg.slice(0, 160)}`);
    }
  }
  return out;
}
