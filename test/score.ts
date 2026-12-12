// How much of what Zerion shows do we find? `source test/env.sh && ZERION_API_KEY=… node test/score.ts [wallets.json] [-v]`
//
// Coin by coin, whatever the protocol is called: a Zerion row (a network, a coin, an amount, dollars) is FOUND when
// one of our positions on that network has the same coin within 2% of the amount (or Zerion names the staking
// token where we name the coin inside it: its sVVV is our VVV). Each of ours is used once.
// The score is found dollars over Zerion's dollars, for each wallet and in all. Zerion's answers are kept in
// test/zerion/ (delete a file to ask again). The biggest rows not found are listed: that is the work list.
// Zerion is not the truth: it keeps rows for positions that are gone. A row proven gone on the chain goes in
// test/zerion-wrong.json (by wallet and Zerion's row id) and is left out.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getAddress } from "viem";
import { chains } from "../src/chains.ts";
import { positions } from "../src/positions.ts";

const here = (f: string) => new URL(f, import.meta.url);
const ZERION: Record<string, number> = { ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10 };
const verbose = process.argv.includes("-v");
const file = process.argv.slice(2).find(a => a.endsWith(".json")) ?? "wallets.json";
const wallets = JSON.parse(readFileSync(here(file), "utf8")).wallets as { address: string; label: string }[];
const wrong: Record<string, string[]> = existsSync(here("zerion-wrong.json")) ? JSON.parse(readFileSync(here("zerion-wrong.json"), "utf8")) : {};
const cs = chains();
const mine = new Set(cs.map(c => c.id));
mkdirSync(here("zerion/"), { recursive: true });

async function zerion(a: string) {
  const f = here(`zerion/${a.toLowerCase()}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const key = process.env.ZERION_API_KEY;
  if (!key) throw new Error("ZERION_API_KEY needed (or a kept answer in test/zerion/)");
  const q = new URLSearchParams({ "filter[positions]": "only_complex", "filter[trash]": "only_non_trash", "filter[chain_ids]": Object.keys(ZERION).join(","), currency: "usd", sort: "value" });
  const r = await fetch(`https://api.zerion.io/v1/wallets/${a}/positions/?${q}`, { headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, accept: "application/json" } });
  if (!r.ok) throw new Error(`Zerion ${r.status}`);
  const j = await r.json();
  writeFileSync(f, JSON.stringify(j));
  return j;
}

// ETH and WETH are the same coin here (a pool position holds WETH, Zerion says ETH), and so on
const sym = (s: string) => s.toUpperCase().replace(/^W(ETH|BTC)$/, "$1").replace("USD₮0", "USDT0");
const $ = (v: number) => `$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
type Miss = { usd: number; wallet: string; chain: number; protocol: string; name: string; coin: string; amount: number; when: string; pool: string };
const misses: Miss[] = [];
const perProtocol = new Map<string, { found: number; all: number }>();
let foundAll = 0, all = 0, good = 0, counted = 0, failed = 0;
for (const w of wallets) {
  let zj: any, o: Awaited<ReturnType<typeof positions>>;
  try {
    [zj, o] = await Promise.all([zerion(w.address), positions(cs, getAddress(w.address))]);
  } catch (e: any) {
    failed++;
    console.log(`${w.label.slice(0, 26).padEnd(26)} FAILED ${String(e?.message || e).slice(0, 120)}`);
    continue;
  }
  for (const f of o.failed) console.log(`${w.label.slice(0, 26).padEnd(26)} FAILED ${f}`);
  if (o.failed.length) failed++;
  const parts = o.positions.flatMap(p => p.parts.map(x => ({ chain: p.chainId, token: x.token.toLowerCase(), sym: sym(x.symbol), amount: x.amount, receipts: p.receipts, used: false })));
  const rows = (zj.data ?? [])
    .map((x: any) => {
      const at = x.attributes ?? {}, chainName = x.relationships?.chain?.data?.id;
      return { id: x.id as string, chain: ZERION[chainName], usd: Math.abs(Number(at.value) || 0), amount: Number(at.quantity?.float) || 0, sym: sym(at.fungible_info?.symbol || "?"), token: String(at.fungible_info?.implementations?.find((i: any) => i.chain_id === chainName)?.address || "").toLowerCase(), protocol: at.protocol || "?", name: at.name || "", when: String(at.updated_at || "").slice(0, 10), pool: at.pool_address || "", show: !!at.flags?.displayable };
    })
    .filter((r: any) => r.chain && mine.has(r.chain) && r.show && r.usd >= 1 && !wrong[w.address.toLowerCase()]?.includes(r.id))
    .sort((a: any, b: any) => b.usd - a.usd);
  let found = 0, total = 0;
  for (const r of rows) {
    total += r.usd;
    const hit = parts.find(p => !p.used && p.chain === r.chain && (p.token === r.token || p.sym === r.sym || (r.token && p.receipts.includes(r.token))) && Math.abs(p.amount - r.amount) <= 0.02 * Math.max(p.amount, r.amount));
    const t = perProtocol.get(r.protocol) ?? { found: 0, all: 0 };
    t.all += r.usd;
    if (hit) (hit.used = true), (found += r.usd), (t.found += r.usd);
    else misses.push({ usd: r.usd, wallet: w.label, chain: r.chain, protocol: r.protocol, name: r.name, coin: r.sym, amount: r.amount, when: r.when, pool: r.pool });
    perProtocol.set(r.protocol, t);
  }
  foundAll += found;
  all += total;
  if (total >= 100) {
    counted++;
    if (found >= 0.9 * total) good++;
  }
  if (total >= 1 && (verbose || found < 0.9 * total)) console.log(`${w.label.slice(0, 26).padEnd(26)} ${String(total ? Math.round((100 * found) / total) : 100).padStart(3)}%  found ${$(found).padStart(12)} of ${$(total).padStart(12)}`);
}
console.log(`\n${wallets.length} wallets (${file}) on ${cs.map(c => c.name).join(", ")}${failed ? `, ${failed} with a failure` : ""}`);
console.log(`Found ${$(foundAll)} of the ${$(all)} Zerion shows: ${all ? Math.round((100 * foundAll) / all) : 0}%`);
console.log(`${good} of the ${counted} wallets with $100 or more on Zerion are at 90% or better`);
console.log("\nBy protocol, the most dollars not found:");
for (const [p, t] of [...perProtocol].sort((a, b) => b[1].all - b[1].found - (a[1].all - a[1].found)).slice(0, 18)) if (t.all - t.found >= 1) console.log(`  ${p.padEnd(22)} found ${$(t.found).padStart(12)} of ${$(t.all).padStart(12)}`);
console.log("\nThe biggest rows not found:");
for (const m of misses.sort((a, b) => b.usd - a.usd).slice(0, 30)) console.log(`  ${$(m.usd).padStart(10)} ${m.wallet.slice(0, 22).padEnd(22)} ${String(m.chain).padEnd(6)} ${m.protocol.slice(0, 16).padEnd(16)} ${m.name.slice(0, 36).padEnd(36)} ${m.amount.toPrecision(6)} ${m.coin}  Zerion read ${m.when.startsWith("1970") ? "no date" : m.when}  ${m.pool}`);
process.exit(0);
