import { aave } from "./aave.ts";
import type { ChainCfg } from "./chains.ts";
import { compound } from "./compound.ts";
import { morpho } from "./morpho.ts";
import { slipstream } from "./slipstream.ts";
import type { Position } from "./types.ts";
import { shape } from "./types.ts";
import { univ3 } from "./univ3.ts";

type A = `0x${string}`;
const READERS = { aave, compound, morpho, univ3, slipstream };

/**
 * A wallet's positions on the networks given: every reader on every network at once. One that fails is named in
 * `failed` ("Base morpho: …") and the rest still answer: a list with a hole says so, never "nothing there".
 * Positions under a dollar are left out (dust rewards and leftovers), biggest first: as Instant Wallet's route.
 */
export async function positions(cs: ChainCfg[], wallet: A): Promise<{ positions: Position[]; failed: string[] }> {
  const failed: string[] = [];
  const got = await Promise.all(
    cs.flatMap(c =>
      Object.entries(READERS).map(([name, read]) =>
        read(c, wallet).catch(e => {
          failed.push(`${c.name} ${name}: ${String(e?.shortMessage || e?.message || e).slice(0, 160)}`);
          return [];
        }),
      ),
    ),
  );
  return {
    positions: got
      .flat()
      .map(shape)
      .filter(p => Math.abs(p.usd) >= 1)
      .sort((a, b) => b.usd - a.usd),
    failed,
  };
}
