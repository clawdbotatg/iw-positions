import { parseAbi } from "viem";
import type { ChainCfg } from "./chains.ts";
import { prices } from "./price.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Sky staking (the "lockstake engine"). Staked SKY is not under the wallet's address: the engine makes each staker
 * a small contract of its own (an "urn"), numbered from 0, and the SKY is collateral there, in Maker's books (the
 * vat). So: how many urns the wallet has, each urn's SKY and what it has borrowed against it (USDS), and the reward
 * waiting in the farm the urn chose.
 */
type A = `0x${string}`;
const abi = parseAbi([
  "function ownerUrnsCount(address) view returns (uint256)",
  "function ownerUrns(address, uint256) view returns (address)",
  "function urnFarms(address) view returns (address)",
  "function ilk() view returns (bytes32)",
  "function sky() view returns (address)",
  "function usds() view returns (address)",
  "function vat() view returns (address)",
  "function urns(bytes32, address) view returns (uint256 ink, uint256 art)",
  "function ilks(bytes32) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
  "function earned(address) view returns (uint256)",
  "function rewardsToken() view returns (address)",
]);

export async function sky(c: ChainCfg, wallet: A): Promise<Found[]> {
  const e = c.sky;
  if (!e) return [];
  const count = Number(await c.client.readContract({ address: e.engine, abi, functionName: "ownerUrnsCount", args: [wallet] }));
  if (!count) return [];
  const n = Math.min(count, 20);
  const [ilk, coin, usds, vat, ...urns] = await c.client.multicall({
    contracts: [
      { address: e.engine, abi, functionName: "ilk" },
      { address: e.engine, abi, functionName: "sky" },
      { address: e.engine, abi, functionName: "usds" },
      { address: e.engine, abi, functionName: "vat" },
      ...Array.from({ length: n }, (_, i) => ({ address: e.engine, abi, functionName: "ownerUrns", args: [wallet, BigInt(i)] })),
    ] as any[],
    allowFailure: false,
  }) as [A, A, A, A, ...A[]];
  const [rate, ...r] = await c.client.multicall({
    contracts: [
      { address: vat, abi, functionName: "ilks", args: [ilk] },
      ...urns.flatMap(u => [{ address: vat, abi, functionName: "urns", args: [ilk, u] }, { address: e.engine, abi, functionName: "urnFarms", args: [u] }]),
    ] as any[],
    allowFailure: false,
  }) as [readonly bigint[], ...any[]];
  const farms = urns.map((_, i) => r[i * 2 + 1] as A);
  const live = farms.map((f, i) => ({ f, u: urns[i] })).filter(x => !/^0x0+$/.test(x.f));
  const rw = await c.client.multicall({ contracts: live.flatMap(x => [{ address: x.f, abi, functionName: "earned", args: [x.u] }, { address: x.f, abi, functionName: "rewardsToken" }] as const) });
  const reward = new Map(live.map((x, i) => [x.u, rw[i * 2].status === "success" && rw[i * 2 + 1].status === "success" ? { amount: rw[i * 2].result as bigint, token: rw[i * 2 + 1].result as A } : null]));
  const toks = [coin, usds, ...[...reward.values()].flatMap(x => (x ? [x.token] : []))];
  const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
  const part = (type: Part["type"], token: A, v: bigint): Part[] => {
    const m = mt.get(token.toLowerCase());
    if (!m || v <= 0n) return [];
    const amount = units(v, m.decimals);
    return [{ type, token, symbol: m.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }];
  };
  return urns.flatMap((u, i) => {
    const [ink, art] = r[i * 2] as readonly [bigint, bigint];
    const rwd = reward.get(u);
    const parts = [...part("staked", coin, ink), ...part("loan", usds, (art * rate[1]) / 10n ** 27n), ...(rwd ? part("reward", rwd.token, rwd.amount) : [])];
    return parts.length ? [{ id: `sky:${c.id}:${u.toLowerCase()}`, chainId: c.id, name: `Sky staking${count > 1 ? ` #${i + 1}` : ""}`, protocol: "Sky", parts, receipts: [], url: e.url }] : [];
  });
}
