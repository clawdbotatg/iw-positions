import { hexToString, parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Maker vaults (the old CDPs, multi-collateral DAI): the vaults the address owns in Maker's CDP manager, each with
 * its collateral and its DAI debt (art × the collateral type's rate). Most people's vaults belong to their DSProxy,
 * not their wallet: src/controlled.ts finds that, and it is read here like the wallet. One row a vault.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function getCdpsAsc(address manager, address guy) view returns (uint256[] ids, address[] urns, bytes32[] ilks)",
  "function urns(bytes32, address) view returns (uint256 ink, uint256 art)",
  "function ilks(bytes32) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
  "function gem(bytes32) view returns (address)",
]);

export async function maker(c: ChainCfg, wallet: A): Promise<Found[]> {
  const m = c.maker;
  if (!m) return [];
  const [ids, urns, ilks] = await c.client.readContract({ address: m.getCdps, abi, functionName: "getCdpsAsc", args: [m.manager, wallet] });
  if (!ids.length) return [];
  const r = await c.client.multicall({
    contracts: ids.flatMap((_, i) => [{ address: m.vat, abi, functionName: "urns", args: [ilks[i], urns[i]] }, { address: m.vat, abi, functionName: "ilks", args: [ilks[i]] }, { address: m.ilkRegistry, abi, functionName: "gem", args: [ilks[i]] }] as const),
  });
  const rows = ids.flatMap((id, i) => {
    const u = r[i * 3], k = r[i * 3 + 1], g = r[i * 3 + 2];
    if (u.status !== "success" || k.status !== "success" || g.status !== "success") return [];
    const [ink, art] = u.result as readonly [bigint, bigint];
    // the vat counts every collateral in 18 decimals, whatever the coin's own
    return ink > 0n || art > 0n ? [{ id, ilk: hexToString(ilks[i], { size: 32 }), gem: g.result as A, ink, debt: (art * (k.result as readonly bigint[])[1]) / 10n ** 27n }] : [];
  });
  if (!rows.length) return [];
  const toks = [...new Set([...rows.map(x => x.gem), m.dai])];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  return rows.map(x => {
    const parts: Part[] = [];
    const t = mt.get(x.gem.toLowerCase());
    if (t && x.ink > 0n) parts.push({ type: "deposit", token: x.gem, symbol: t.symbol, amount: units(x.ink, 18), usd: units(x.ink, 18) * (px.get(x.gem.toLowerCase()) ?? 0) });
    if (x.debt > 0n) parts.push({ type: "loan", token: m.dai, symbol: "DAI", amount: units(x.debt, 18), usd: units(x.debt, 18) * (px.get(m.dai.toLowerCase()) ?? 1) });
    return { id: `maker:${c.id}:${x.id}`, chainId: c.id, name: `Maker ${x.ilk} Vault #${x.id}`, protocol: "Maker", parts, receipts: [], url: "https://summer.fi" };
  });
}
