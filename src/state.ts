import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/**
 * What a wallet's history search found, kept in a file (STATE, default state.json) so the next ask only searches the
 * blocks since: per network and wallet, the last block searched, its Morpho markets and the vaults it put money in.
 */
export type Seen = { to: number; markets: string[]; vaults: string[] };
const file = process.env.STATE || "state.json";
let all: Record<string, Seen> = {};
try {
  if (existsSync(file)) all = JSON.parse(readFileSync(file, "utf8"));
} catch {}

export const seen = (k: string): Seen => all[k] ?? { to: -1, markets: [], vaults: [] };
let timer: NodeJS.Timeout | null = null;
export function keep(k: string, v: Seen) {
  all[k] = v;
  timer ??= setTimeout(() => {
    timer = null;
    try {
      writeFileSync(file + ".tmp", JSON.stringify(all));
      renameSync(file + ".tmp", file);
    } catch (e) {
      console.error("state not written:", String(e).slice(0, 120));
    }
  }, 500);
}
