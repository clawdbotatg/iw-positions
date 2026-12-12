import { hexToString, parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";

type A = `0x${string}`;
export type Meta = { symbol: string; decimals: number };

const abi = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const abi32 = parseAbi(["function symbol() view returns (bytes32)"]);
const kept = new Map<string, Meta>();

/** A token's symbol and decimals, read once and kept. A token that won't say (MKR's symbol is bytes32) gets "?". */
export async function meta(c: ChainCfg, tokens: A[]): Promise<Map<string, Meta>> {
  const need = [...new Set(tokens.map(t => t.toLowerCase() as A))].filter(t => !kept.has(`${c.id}:${t}`));
  if (need.length) {
    const r = await c.client.multicall({ contracts: need.flatMap(address => [{ address, abi, functionName: "symbol" }, { address, abi, functionName: "decimals" }] as const) });
    await Promise.all(
      need.map(async (t, i) => {
        let symbol = r[i * 2].status === "success" ? String(r[i * 2].result) : "";
        if (!symbol) symbol = await c.client.readContract({ address: t, abi: abi32, functionName: "symbol" }).then(b => hexToString(b, { size: 32 }), () => "?");
        const d = r[i * 2 + 1];
        if (d.status === "success") kept.set(`${c.id}:${t}`, { symbol: symbol.slice(0, 24), decimals: Number(d.result) });
      }),
    );
  }
  const out = new Map<string, Meta>();
  for (const t of tokens) {
    const m = kept.get(`${c.id}:${t.toLowerCase()}`);
    if (m) out.set(t.toLowerCase(), m);
  }
  return out;
}

/** base units → a number (15 digits is plenty for a dollar value) */
export const units = (v: bigint, decimals: number) => Number(v) / 10 ** decimals;
