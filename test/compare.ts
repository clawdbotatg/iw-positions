// Ours against Zerion, wallet by wallet: `source test/env.sh && ZERION_API_KEY=… node test/compare.ts [how many] [-v]`
//
// For every wallet in test/wallets.json: Zerion's positions (asked once, kept in test/zerion/; delete the folder to
// ask again) and ours, summed by network and protocol. A line agrees when the dollars are within 2% or $2. Zerion's
// answer is as old as its file, so prices have moved a little: run both close together for a fair read.
// The end says how much of what Zerion shows we read at all, and which protocols we don't.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getAddress } from "viem";
import { chains } from "../src/chains.ts";
import { positions } from "../src/positions.ts";

const here = (f: string) => new URL(f, import.meta.url);
const ZERION: Record<string, number> = { ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10 };
const OURS = new Set(["Aave V3", "Spark", "Compound V3", "Morpho", "Uniswap V3", "PancakeSwap V3", "Uniswap V4", "Aave V4", "Aero", "Aerodrome V3", "Velodrome V3"]);
// Zerion calls a Morpho market position "Morpho Blue" on some networks and "Morpho" on others: one name here
const fam = (p: string) => (p === "Morpho Blue" ? "Morpho" : p);
const verbose = process.argv.includes("-v");
const n = Number(process.argv.find(a => /^\d+$/.test(a)) || 1000);
const wallets = (JSON.parse(readFileSync(here("wallets.json"), "utf8")).wallets as { address: string; label: string }[]).slice(0, n);
const cs = chains();
const mine = new Set(cs.map(c => c.id));
mkdirSync(here("zerion/"), { recursive: true });

async function zerion(a: string) {
  const f = here(`zerion/${a.toLowerCase()}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const key = process.env.ZERION_API_KEY;
  if (!key) throw new Error("ZERION_API_KEY needed (or a kept answer in test/zerion/)");
  const q = new URLSearchParams({ "filter[positions]": "only_complex", "filter[trash]": "only_non_trash", "filter[chain_ids]": Object.keys(ZERION).join(","), currency: "usd", sort: "value" });
  const r = await fetch(`https://api.zerion.io/v1/wallets/${a}/positions/?${q}`, { headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, accept: "application/json", "user-agent": "curl/8.7.1" } });
  if (!r.ok) throw new Error(`Zerion ${r.status}`);
  const j = await r.json();
  writeFileSync(f, JSON.stringify(j));
  return j;
}

// Zerion's rows as Instant Wallet's /api/positions groups them: by group, loans against, under $1 left out
function zerionSums(j: any) {
  const groups = new Map<string, { k: string; protocol: string; usd: number; old: string }>();
  for (const x of j.data ?? []) {
    const at = x.attributes ?? {};
    const chainId = ZERION[x.relationships?.chain?.data?.id];
    if (!chainId || !mine.has(chainId) || !at.flags?.displayable) continue;
    const v = Number(at.value) || 0;
    const id = at.group_id || x.id;
    const g = groups.get(id) ?? { k: `${chainId} ${fam(at.protocol || "?")}`, protocol: fam(at.protocol || "?"), usd: 0, old: "9" };
    // when Zerion last read this row (it reads a wallet's positions now and then, not when asked)
    const when = String(at.updated_at || "").slice(0, 10);
    if (when < g.old) g.old = when;
    g.usd += at.position_type === "loan" ? -v : v;
    groups.set(id, g);
  }
  const sums = new Map<string, { usd: number; gross: number; n: number; protocol: string; old: string }>();
  for (const g of groups.values()) {
    if (Math.abs(g.usd) < 1) continue;
    const s = sums.get(g.k) ?? { usd: 0, gross: 0, n: 0, protocol: g.protocol, old: "9" };
    if (g.old < s.old) s.old = g.old;
    s.usd += g.usd;
    s.gross += Math.abs(g.usd);
    s.n++;
    sums.set(g.k, s);
  }
  return sums;
}

const $ = (v: number) => `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`.padStart(12);
let agree = 0, differ = 0, stale = 0, failedWallets = 0;
// Zerion reads a wallet now and then: a line whose rows it last read over a day ago (or gives no date for) is not a
// fair check of ours, and is counted apart
const dayAgo = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
const per = new Map<string, { agree: number; differ: number; stale: number }>();
const missed = new Map<string, { n: number; usd: number }>();
let covered = 0, all = 0;
for (const w of wallets) {
  let z: ReturnType<typeof zerionSums>, o: Awaited<ReturnType<typeof positions>>;
  try {
    [z, o] = await Promise.all([zerion(w.address).then(zerionSums), positions(cs, getAddress(w.address))]);
  } catch (e: any) {
    failedWallets++;
    console.log(`${w.label.slice(0, 26).padEnd(26)} FAILED ${String(e?.message || e).slice(0, 120)}`);
    continue;
  }
  for (const f of o.failed) console.log(`${w.label.slice(0, 26).padEnd(26)} FAILED ${f}`);
  if (o.failed.length) failedWallets++;
  const ours = new Map<string, { usd: number; n: number }>();
  for (const p of o.positions) {
    const k = `${p.chainId} ${fam(p.protocol)}`;
    const s = ours.get(k) ?? { usd: 0, n: 0 };
    s.usd += p.usd;
    s.n++;
    ours.set(k, s);
  }
  for (const [k, s] of z) {
    all += s.gross;
    if (OURS.has(s.protocol)) covered += s.gross;
    else {
      const m = missed.get(s.protocol) ?? { n: 0, usd: 0 };
      m.n += s.n;
      m.usd += s.gross;
      missed.set(s.protocol, m);
    }
  }
  for (const k of new Set([...ours.keys(), ...[...z.keys()].filter(k => OURS.has(z.get(k)!.protocol))])) {
    const a = ours.get(k)?.usd ?? 0, b = z.get(k)?.usd ?? 0;
    const ok = Math.abs(a - b) <= Math.max(2, 0.02 * Math.max(Math.abs(a), Math.abs(b)));
    const proto = k.slice(k.indexOf(" ") + 1);
    const t = per.get(proto) ?? { agree: 0, differ: 0, stale: 0 };
    const old = !ok && !!z.get(k) && (z.get(k)!.old < dayAgo || z.get(k)!.old.startsWith("1970"));
    ok ? (agree++, t.agree++) : old ? (stale++, t.stale++) : (differ++, t.differ++);
    per.set(proto, t);
    if (!ok || verbose) console.log(`${w.label.slice(0, 26).padEnd(26)} ${ok ? "ok    " : old ? "old   " : "DIFFER"} ${k.padEnd(20)} ours ${$(a)} (${ours.get(k)?.n ?? 0})  Zerion ${$(b)} (${z.get(k)?.n ?? 0})${!ok && z.get(k) ? `  Zerion's oldest row: ${z.get(k)!.old.startsWith("1970") ? "no date" : z.get(k)!.old}` : ""}`);
  }
}
console.log(`\n${wallets.length} wallets on ${cs.map(c => c.name).join(", ")}: ${agree} lines agree, ${differ} differ, ${stale} more differ where Zerion's rows are over a day old${failedWallets ? `, ${failedWallets} wallets with a failure` : ""}`);
for (const [p, t] of per) console.log(`  ${p.padEnd(14)} ${t.agree} agree, ${t.differ} differ, ${t.stale} Zerion old`);
console.log(`Of what Zerion shows on these wallets (${$(all).trim()}), the protocols we read hold ${$(covered).trim()} (${all ? Math.round((100 * covered) / all) : 0}%). Not read:`);
for (const [p, m] of [...missed].sort((a, b) => b[1].usd - a[1].usd).slice(0, 15)) console.log(`  ${p.padEnd(22)} ${String(m.n).padStart(4)} positions ${$(m.usd)}`);
process.exit(differ || failedWallets ? 1 : 0);
