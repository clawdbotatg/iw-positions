import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAddress, isAddress } from "viem";
import { NETWORKS, chains } from "./chains.ts";
import { positions } from "./positions.ts";
import type { Position } from "./types.ts";

/**
 * iw-positions: a wallet's DeFi positions from your own node. README.md says how to run it.
 *
 *   GET /positions?address=0x…[&fresh=1][&chain=8453]   { positions: Position[], failed?: string[] }: Instant Wallet's
 *                       /api/positions shape (src/types.ts), each with its parts. Kept a minute; fresh=1 asks again
 *                       (but not within 5 s). failed: the readers that didn't answer, when any.
 *   GET /status         the networks it reads and what it reads on each
 */
const PORT = Number(process.env.POSITIONS_PORT || 4200);
const KEEP_MS = 60_000;

process.on("unhandledRejection", e => console.error("unhandled:", String((e as any)?.message || e).slice(0, 300)));
process.on("uncaughtException", e => console.error("uncaught:", String(e?.stack || e).slice(0, 600)));

// Instant Wallet's Settings → No external traffic: a file beside the state file ({ nodes: { chainId: url } }).
// While it's there, every fetch to anywhere but this computer, your home network or your nodes is refused.
const noExt = process.env.NO_EXTERNAL_FILE || join(dirname(resolve(process.env.STATE || "state.json")), "no-external.json");
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  let on: { nodes?: Record<string, string> } | null = null;
  try {
    on = JSON.parse(readFileSync(noExt, "utf8"));
  } catch {}
  if (on) {
    const host = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const home = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$)/.test(host) || /\.(local|onion)$/.test(host) || Object.values(on.nodes ?? {}).some(u => URL.canParse(u) && new URL(u).hostname.toLowerCase() === host);
    if (!home) throw new TypeError(`No external traffic: ${host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

let cs = chains();
if (!cs.length) console.error(`No networks yet: set RPC_URL_<chainId>=<your node> (it knows ${NETWORKS.join(", ")}). See README.md.`);

// Beside an iw-indexer (INDEXER_URL): the nodes set in Instant Wallet's Settings are kept by the indexer (GET /node),
// and win over RPC_URL_<chainId>, as there. Asked at the start and every 30 s; a change is taken up at once.
let nodesWere = "";
async function followIndexer() {
  const j = await realFetch(`${process.env.INDEXER_URL}/node`, { signal: AbortSignal.timeout(3000) })
    .then(r => (r.ok ? r.json() : null))
    .catch(() => null);
  if (!j?.nodes) return;
  const now = JSON.stringify(j.nodes);
  if (now === nodesWere) return;
  nodesWere = now;
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [id, url] of Object.entries(j.nodes as Record<string, string>)) env[`RPC_URL_${id}`] = url;
  cs = chains(env);
  cache.clear();
  console.log(`networks: ${cs.map(c => c.name).join(", ") || "none"}`);
}
if (process.env.INDEXER_URL) {
  followIndexer();
  setInterval(followIndexer, 30_000);
}

const cache = new Map<string, { at: number; v: { positions: Position[]; failed: string[] } }>();
const asking = new Map<string, Promise<{ positions: Position[]; failed: string[] }>>();
const json = (res: any, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  const u = new URL(req.url || "/", "http://x");
  try {
    if (u.pathname === "/positions") {
      const a = u.searchParams.get("address") || "";
      if (!isAddress(a)) return json(res, 400, { error: "address required" });
      const only = Number(u.searchParams.get("chain")) || 0;
      const k = `${a.toLowerCase()}:${only}`;
      const hit = cache.get(k);
      if (hit && Date.now() - hit.at < (u.searchParams.get("fresh") ? 5_000 : KEEP_MS)) return json(res, 200, { positions: hit.v.positions, ...(hit.v.failed.length ? { failed: hit.v.failed } : {}) });
      let p = asking.get(k);
      if (!p) {
        p = positions(only ? cs.filter(c => c.id === only) : cs, getAddress(a)).finally(() => asking.delete(k));
        asking.set(k, p);
      }
      const v = await p;
      // an answer with a hole isn't kept: the next ask tries again
      if (!v.failed.length) cache.set(k, { at: Date.now(), v });
      if (cache.size > 2000) cache.delete(cache.keys().next().value!);
      return json(res, 200, { positions: v.positions, ...(v.failed.length ? { failed: v.failed } : {}) });
    }
    if (u.pathname === "/status")
      return json(res, 200, {
        networks: cs.map(c => ({ id: c.id, name: c.name, reads: [...new Set((c.aave ?? []).map(m => m.name)), ...(c.comets?.length ? ["Compound V3"] : []), ...(c.morpho ? ["Morpho", "Morpho Blue"] : []), ...(c.uniV3 ? ["Uniswap V3"] : []), ...(c.pancakeV3 ? ["PancakeSwap V3"] : []), ...(c.uniV4?.posm ? ["Uniswap V4"] : []), ...(c.aaveV4 ? ["Aave V4"] : []), ...(c.eigen ? ["EigenLayer"] : []), ...(c.sky ? ["Sky"] : [])] })),
        known: NETWORKS,
      });
    json(res, 404, { error: "not found" });
  } catch (e: any) {
    console.error(u.pathname, String(e?.message || e).slice(0, 200));
    json(res, 500, { error: "failed" });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`iw-positions on http://127.0.0.1:${PORT}: ${cs.map(c => c.name).join(", ") || "no networks"}`));
