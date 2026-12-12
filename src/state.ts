import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/**
 * What a wallet's history search found (src/history.ts), kept in a file (STATE, default state.json) so the next ask
 * only searches the blocks since. Per network and wallet: how far each search has got, and what was found under each
 * name. `sig` names the searches it was made with: when they change (a new protocol), it is searched again.
 */
export type Seen = { sig: string; to: Record<string, number>; found: Record<string, string[]> };
const file = process.env.STATE || "state.json";
let all: Record<string, Seen> = {};
try {
  if (existsSync(file)) all = JSON.parse(readFileSync(file, "utf8"));
} catch {}

export const seen = (k: string, sig: string): Seen => (all[k]?.sig === sig ? all[k] : { sig, to: {}, found: {} });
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
