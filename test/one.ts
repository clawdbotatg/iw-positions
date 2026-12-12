// One wallet's positions, printed: `node test/one.ts 0x…`
import { getAddress } from "viem";
import { chains } from "../src/chains.ts";
import { positions } from "../src/positions.ts";

const t = Date.now();
const r = await positions(chains(), getAddress(process.argv[2]));
for (const p of r.positions) {
  const parts = p.parts.map(x => `${x.type[0]}:${x.amount.toPrecision(6)} ${x.symbol}`).join(" ");
  console.log(String(p.chainId).padEnd(6), p.protocol.padEnd(12), p.name.slice(0, 44).padEnd(44), p.type.padEnd(8), `$${p.usd.toFixed(2)}`.padStart(14), parts);
}
for (const f of r.failed) console.log("FAILED", f);
console.log(`${r.positions.length} positions, ${((Date.now() - t) / 1000).toFixed(1)} s`);
process.exit(0);
