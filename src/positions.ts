import { aave } from "./aave.ts";
import type { ChainCfg } from "./chains.ts";
import { compound } from "./compound.ts";
import { controlled } from "./controlled.ts";
import { held } from "./held.ts";
import { maker } from "./maker.ts";
import { morpho } from "./morpho.ts";
import { slipstream } from "./slipstream.ts";
import type { Position } from "./types.ts";
import { shape } from "./types.ts";
import { pancakeV3, univ3 } from "./univ3.ts";
import { interfold } from "./interfold.ts";
import { univ4 } from "./univ4.ts";
import { aaveV4 } from "./aavev4.ts";
import { probe } from "./probe.ts";
import { eigen } from "./eigen.ts";
import { sky } from "./sky.ts";

type A = `0x${string}`;
const READERS = { aave, aaveV4, compound, morpho, univ3, univ4, pancakeV3, slipstream, maker, interfold, eigen, sky, held, probe };

/**
 * A wallet's positions on the networks given: every reader on every network at once, for the wallet and for each
 * contract it owns (src/controlled.ts; such a position carries `holder`, the contract it sits in). One that fails
 * is named in `failed` ("Base morpho: …") and the rest still answer: a list with a hole says so, never "nothing
 * there". Positions under a dollar are left out (dust rewards and leftovers), biggest first: as Instant Wallet's
 * route.
 */
export async function positions(cs: ChainCfg[], wallet: A): Promise<{ positions: Position[]; failed: string[] }> {
  const failed: string[] = [];
  const got = await Promise.all(
    cs.map(async c => {
      const owned = await controlled(c, wallet).catch(e => {
        failed.push(`${c.name} controlled: ${String(e?.shortMessage || e?.message || e).slice(0, 160)}`);
        return [] as A[];
      });
      const each = await Promise.all(
        [wallet, ...owned].flatMap(who =>
          Object.entries(READERS).map(([name, read]) =>
            read(c, who).then(
              found => found.map(f => shape(who === wallet ? f : { ...f, id: `${f.id}@${who.toLowerCase()}`, holder: who })),
              e => {
                failed.push(`${c.name} ${name}: ${String(e?.shortMessage || e?.message || e).slice(0, 160)}`);
                return [] as Position[];
              },
            ),
          ),
        ),
      );
      // a token one of the named readers has already counted (a Morpho vault share) is not counted again as "held"
      // and a contract that answered the general questions (src/probe.ts) is not counted when anything else names it
      const all = each.flat();
      const named = new Set(all.filter(p => !p.id.startsWith("held:") && !p.id.startsWith("probe")).flatMap(p => p.receipts));
      // nor when the token's own shape has spoken for it. A lock is the other way round: what it says is locked
      // counts, and the wallet's balance of it (voting power, which runs down) does not.
      const heldToo = new Set(all.filter(p => p.id.startsWith("held:")).flatMap(p => p.receipts));
      const locks = new Set(all.filter(p => p.id.startsWith("probe-lock:")).flatMap(p => p.receipts));
      return all.filter(p => (p.id.startsWith("held:") ? !p.receipts.some(r => named.has(r) || locks.has(r)) : p.id.startsWith("probe-lock:") ? !p.receipts.some(r => named.has(r)) : p.id.startsWith("probe:") ? !p.receipts.some(r => named.has(r) || heldToo.has(r)) : true));
    }),
  );
  return {
    positions: got
      .flat()
      .filter(p => Math.abs(p.usd) >= 1)
      .sort((a, b) => b.usd - a.usd),
    failed,
  };
}
