// How much of what Zerion shows do we find? `source test/env.sh && ZERION_API_KEY=… node test/score.ts [wallets.json] [-v]`
//
// Coin by coin, whatever the protocol is called: a Zerion row (a network, a coin, an amount, dollars) is FOUND when
// one of our positions on that network has the same coin within 2% of the amount (or Zerion names the staking
// token where we name the coin inside it: its sVVV is our VVV). Each of ours is used once.
// The score is found dollars over Zerion's dollars, for each wallet and in all. Zerion's answers are kept in
// test/zerion/ (delete a file to ask again). The biggest rows not found are listed: that is the work list.
// Zerion is not the truth: it keeps rows for positions that are gone. A pool position the chain says is gone is
// left out (see gone() below); any other row proven gone goes in test/zerion-wrong.json (by wallet and row id).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getAddress, parseAbi } from "viem";
import { chains } from "../src/chains.ts";
import { history } from "../src/history.ts";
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
let foundAll = 0, all = 0, good = 0, counted = 0, failed = 0, stale = 0;

// Is a row we did not find a position that is gone? Only the chain's own word counts, and only these two:
//   a pool position with a number (#123): on every positions contract of that protocol the NFT is burned, empty,
//     or neither the wallet's nor staked by the wallet
//   a staked pool position: the gauge lists what it holds for the wallet, and we have a row for every one of them,
//     so a row beyond those is one the wallet has unstaked (Zerion keeps a rebalancer's old positions for weeks)
// Anything that cannot be asked is not proof: the row stays a miss.
const proof = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function positions(uint256) view returns (uint96, address, address, address, int24, int24, int24, uint128 liquidity, uint256, uint256, uint128, uint128)",
  "function stakedValues(address) view returns (uint256[])",
  "function stakedContains(address, uint256) view returns (bool)",
  "function position(bytes32, address) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function getPoolDataProvider() view returns (address)",
  "function getReserveTokensAddresses(address) view returns (address aToken, address stableDebt, address variableDebt)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);
type Gone = boolean | string[] | { share: number };
const asked = new Map<string, Promise<Gone>>();
function gone(wallet: `0x${string}`, r: { chain: number; protocol: string; name: string; pool: string; type: string; token: string; amount: number }, ours: Set<string>): Promise<Gone> {
  const c = cs.find(c => c.id === r.chain)!;
  const id = /#(\d+)/.exec(r.name)?.[1];
  const k = `${wallet}:${r.chain}:${r.protocol}:${id ?? r.pool}:${id ? "" : `${r.type}:${r.token}:${r.amount}`}`;
  const hit = asked.get(k);
  if (hit) return hit;
  const p = (async () => {
    if (id) {
      const npms = [...(c.slipstream ?? []).filter(s => s.protocol === r.protocol).map(s => s.npm), ...(r.protocol === "Uniswap V3" && c.uniV3 ? [c.uniV3.npm] : [])];
      if (!npms.length) return false;
      for (const address of npms) {
        const owner = await c.client.readContract({ address, abi: proof, functionName: "ownerOf", args: [BigInt(id)] }).catch(e => (/revert/i.test(String(e?.message)) ? null : undefined));
        if (owner === undefined) return false; // could not ask
        if (owner === null) continue; // burned
        const pos = await c.client.readContract({ address, abi: proof, functionName: "positions", args: [BigInt(id)] }).catch(() => null);
        if (!pos) return false;
        if (pos[7] === 0n) continue; // empty
        if (owner.toLowerCase() === wallet.toLowerCase()) return false;
        const staked = await c.client.readContract({ address: owner, abi: proof, functionName: "stakedContains", args: [wallet, BigInt(id)] }).catch(() => null);
        if (staked !== false) return false;
      }
      return true;
    }
    if (r.type === "staked" && /^0x[0-9a-f]{40}$/i.test(r.pool) && (c.slipstream ?? []).some(s => s.protocol === r.protocol)) {
      const ids = await c.client.readContract({ address: r.pool as `0x${string}`, abi: proof, functionName: "stakedValues", args: [wallet] }).catch(() => null);
      return !!ids && ids.every(i => ours.has(`${r.chain}:${i}`)) && (ids.length ? ids.map(i => `${r.chain}:${i}`) : true);
    }
    const markets = (c.aave ?? []).filter(m => m.name === r.protocol);
    if (markets.length && /^0x[0-9a-f]{40}$/.test(r.token) && (r.type === "deposit" || r.type === "loan")) {
      // Aave's own tokens say what the wallet has of this coin, in every market of that name: if that is not
      // Zerion's amount, Zerion's row is an old reading. Returned: the share of the row that is still there.
      let have = 0n, listed = false, decimals = 18;
      for (const m of markets) {
        const data = await c.client.readContract({ address: m.provider, abi: proof, functionName: "getPoolDataProvider" }).catch(() => null);
        const t = data && (await c.client.readContract({ address: data, abi: proof, functionName: "getReserveTokensAddresses", args: [r.token as `0x${string}`] }).catch(() => null));
        if (!t) return false;
        if (/^0x0+$/.test(t[0])) continue;
        listed = true;
        for (const address of r.type === "deposit" ? [t[0]] : [t[1], t[2]].filter(a => !/^0x0+$/.test(a))) {
          const [b, d] = await Promise.all([c.client.readContract({ address, abi: proof, functionName: "balanceOf", args: [wallet] }), c.client.readContract({ address, abi: proof, functionName: "decimals" })]).catch(() => [null, 18] as const);
          if (b === null) return false;
          (have += b), (decimals = Number(d));
        }
      }
      if (!listed) return false;
      const share = Number(have) / 10 ** decimals / r.amount;
      return share > 0.98 && share < 1.02 ? false : share < 0.001 ? true : { share: Math.min(1, share) };
    }
    if (r.protocol === "Morpho Blue" && c.morpho) {
      // every market the wallet ever used is in its history (Morpho's own events): none of them holds anything of
      // the wallet's that we do not show, so the row is a deposit or loan since taken out
      const markets = ((await history(c, wallet))["morpho.market"] ?? []) as `0x${string}`[];
      const pos = await c.client.multicall({ contracts: markets.map(m => ({ address: c.morpho!.blue, abi: proof, functionName: "position", args: [m, wallet] }) as const) }).catch(() => null);
      return !!pos && pos.every((p, i) => p.status === "success" && (ours.has(`${r.chain}:${markets[i]}`) || (p.result as readonly bigint[]).every(v => v < 10n ** 12n)));
    }
    return false;
  })();
  asked.set(k, p);
  return p;
}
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
  // what the general search (src/probe.ts) found, for a person to look at: it is the reader most able to be wrong
  for (const p of o.positions) if (p.id.startsWith("probe") ||(p.id.startsWith("held:") && p.parts.some(x => x.type === "loan"))) console.log(`PROBE ${w.address} ${p.id} $${p.usd.toFixed(0)} ${p.name} | ${p.parts.map(x => `${x.amount.toPrecision(6)} ${x.symbol}`).join(" ")}`);
  const pidOf = (p: { chainId: number; id: string }) => `${p.chainId}:${p.id.replace(/@.*$/, "").split(":").pop()}`;
  const parts = o.positions.flatMap(p => p.parts.map(x => ({ pid: pidOf(p), usd: Math.abs(x.usd), chain: p.chainId, token: x.token.toLowerCase(), sym: sym(x.symbol), amount: x.amount, receipts: p.receipts, multi: p.parts.length > 1, used: false })));
  const rows = (zj.data ?? [])
    .map((x: any) => {
      const at = x.attributes ?? {}, chainName = x.relationships?.chain?.data?.id;
      return { id: x.id as string, chain: ZERION[chainName], usd: Math.abs(Number(at.value) || 0), amount: Number(at.quantity?.float) || 0, sym: sym(at.fungible_info?.symbol || "?"), token: String(at.fungible_info?.implementations?.find((i: any) => i.chain_id === chainName)?.address || "").toLowerCase(), protocol: at.protocol || "?", name: at.name || "", when: String(at.updated_at || "").slice(0, 10), pool: at.pool_address || "", type: String(at.position_type || ""), show: !!at.flags?.displayable };
    })
    .filter((r: any) => r.chain && mine.has(r.chain) && r.show && r.usd >= 1 && !wrong[w.address.toLowerCase()]?.includes(r.id))
    .sort((a: any, b: any) => b.usd - a.usd);
  const ours = new Set(o.positions.map(pidOf));
  const budgets = new Map<string, number>(); // a gauge's positions: our dollars in them not yet counted
  let found = 0, total = 0;
  for (const r of rows) {
    const same = (p: (typeof parts)[number]) => p.chain === r.chain && (p.token === r.token || p.sym === r.sym || (r.token && p.receipts.includes(r.token)));
    const num = /#(\d+)/.exec(r.name)?.[1];
    // the same coin and amount; or the same numbered pool position (a pool's mix of its two coins moves by the hour,
    // and Zerion's reading can be days old)
    let hit = parts.find(p => !p.used && same(p) && Math.abs(p.amount - r.amount) <= 0.02 * Math.max(p.amount, r.amount));
    if (!hit && num) hit = parts.find(p => !p.used && p.pid === `${r.chain}:${num}`);
    // or one coin of a pool share, within 10%: the mix moves with trades (nick.eth's ETH/stETH stake, read by Zerion
    // the day before: 5% more ETH, 3% less stETH, the same dollars)
    if (!hit) hit = parts.find(p => !p.used && p.multi && same(p) && Math.abs(p.amount - r.amount) <= 0.1 * Math.max(p.amount, r.amount));
    if (hit) hit.used = true;
    else {
      const g = await gone(getAddress(w.address), r, ours);
      if (g === true) {
        stale += r.usd;
        continue;
      }
      if (g && typeof g === "object" && !Array.isArray(g)) {
        // Zerion's amount is an old reading: the part still there is found if we show that coin, the rest is gone
        const now = r.usd * g.share;
        stale += r.usd - now;
        const mine = parts.find(p => !p.used && same(p));
        if (mine) mine.used = true;
        total += now;
        const t = perProtocol.get(r.protocol) ?? { found: 0, all: 0 };
        t.all += now;
        if (mine) (found += now), (t.found += now);
        else misses.push({ usd: now, wallet: w.label, chain: r.chain, protocol: r.protocol, name: r.name, coin: r.sym, amount: r.amount * g.share, when: r.when, pool: r.pool });
        perProtocol.set(r.protocol, t);
        continue;
      }
      if (Array.isArray(g)) {
        // staked pool positions carry no number on Zerion: the gauge's own list is all of them and we show each, so
        // Zerion's rows there count as found up to the dollars we show, and the rest is positions since unstaked
        const k = g.join();
        if (!budgets.has(k)) {
          const mine = parts.filter(p => !p.used && g.includes(p.pid));
          budgets.set(k, mine.reduce((s, p) => s + p.usd, 0));
          for (const p of mine) p.used = true;
        }
        const credit = Math.min(r.usd, budgets.get(k)!);
        budgets.set(k, budgets.get(k)! - credit);
        stale += r.usd - credit;
        if (credit <= 0) continue;
        total += credit;
        found += credit;
        const t = perProtocol.get(r.protocol) ?? { found: 0, all: 0 };
        (t.all += credit), (t.found += credit);
        perProtocol.set(r.protocol, t);
        continue;
      }
    }
    total += r.usd;
    const t = perProtocol.get(r.protocol) ?? { found: 0, all: 0 };
    t.all += r.usd;
    if (hit) (found += r.usd), (t.found += r.usd);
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
if (stale) console.log(`Left out: ${$(stale)} of Zerion rows the chain says are gone (burned, empty or unstaked pool positions)`);
console.log(`${good} of the ${counted} wallets with $100 or more on Zerion are at 90% or better`);
console.log("\nBy protocol, the most dollars not found:");
for (const [p, t] of [...perProtocol].sort((a, b) => b[1].all - b[1].found - (a[1].all - a[1].found)).slice(0, 18)) if (t.all - t.found >= 1) console.log(`  ${p.padEnd(22)} found ${$(t.found).padStart(12)} of ${$(t.all).padStart(12)}`);
console.log("\nThe biggest rows not found:");
for (const m of misses.sort((a, b) => b.usd - a.usd).slice(0, 30)) console.log(`  ${$(m.usd).padStart(10)} ${m.wallet.slice(0, 22).padEnd(22)} ${String(m.chain).padEnd(6)} ${m.protocol.slice(0, 16).padEnd(16)} ${m.name.slice(0, 36).padEnd(36)} ${m.amount.toPrecision(6)} ${m.coin}  Zerion read ${m.when.startsWith("1970") ? "no date" : m.when}  ${m.pool}`);
process.exit(0);
