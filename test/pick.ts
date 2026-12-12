// New wallets to test on, picked with no eye to what we can read: `node test/pick.ts <count> <out.json> [seed]`
//
// The senders of transactions in a few recent blocks on each network, kept if they are a person's wallet that has
// been around (no code, 200 to 20,000 transactions sent: under that is a new wallet with nothing in it, over is a
// bot or an exchange). Not picked from any protocol's users, so the score on them is not flattered. The file has
// the same shape as test/wallets.json: run test/score.ts on it.
import { writeFileSync } from "node:fs";
import { chains } from "../src/chains.ts";

const count = Number(process.argv[2] || 40);
const out = process.argv[3] || "tmp/new.json";
const back = BigInt(process.argv[4] || 0); // how many blocks back to start: a different number, different wallets
const cs = chains();
const picked: { address: string; label: string }[] = [];
const seen = new Set<string>();
for (const c of cs) {
  const head = (await c.client.getBlockNumber()) - back;
  const want = Math.ceil(count / cs.length);
  let got = 0;
  for (let i = 0n; i < 40n && got < want; i++) {
    const b = await c.client.getBlock({ blockNumber: head - i * 50n, includeTransactions: true });
    const from = [...new Set(b.transactions.map(t => t.from.toLowerCase()))].filter(a => !seen.has(a)).slice(0, 60);
    from.forEach(a => seen.add(a));
    const info = await Promise.all(from.map(async a => ({ a, n: await c.client.getTransactionCount({ address: a as `0x${string}` }), code: await c.client.getCode({ address: a as `0x${string}` }) })));
    for (const x of info) {
      if (got >= want || x.n < 200 || x.n > 20_000 || (x.code && x.code !== "0x")) continue;
      picked.push({ address: x.a, label: `picked on ${c.id} (${x.n} txs)` });
      got++;
    }
  }
}
writeFileSync(new URL(out, import.meta.url), JSON.stringify({ wallets: picked }, null, 1));
console.log(`${picked.length} wallets written to test/${out}`);
process.exit(0);
