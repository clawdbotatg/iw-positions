// Every address in data/protocols.json, asked a question only the right contract answers. `node test/addresses.ts`
import { parseAbi } from "viem";
import { chains } from "../src/chains.ts";

const abi = parseAbi([
  "function getPool() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getPoolDataProvider() view returns (address)",
  "function baseToken() view returns (address)",
  "function symbol() view returns (string)",
  "function owner() view returns (address)",
  "function isMetaMorpho(address) view returns (bool)",
  "function factory() view returns (address)",
  "function nonfungiblePositionManager() view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
]);
let bad = 0;
const ok = (c: string, what: string, v: unknown) => console.log(`${c.padEnd(9)} ok   ${what} ${String(v).slice(0, 44)}`);
const no = (c: string, what: string, e: any) => (bad++, console.log(`${c.padEnd(9)} FAIL ${what} ${String(e?.shortMessage || e).slice(0, 90)}`));
for (const c of chains()) {
  const r = (address: `0x${string}`, functionName: any, args: any[] = []) => c.client.readContract({ address, abi, functionName, args } as any);
  for (const m of c.aave ?? []) await Promise.all([r(m.provider, "getPool"), r(m.provider, "getPriceOracle"), r(m.provider, "getPoolDataProvider")]).then(v => ok(c.name, `${m.name} ${m.market ?? ""}`, v[0]), e => no(c.name, `${m.name} ${m.market ?? ""} ${m.provider}`, e));
  for (const a of c.comets ?? []) await Promise.all([r(a, "symbol"), r(a, "baseToken")]).then(v => ok(c.name, "comet", v[0]), e => no(c.name, `comet ${a}`, e));
  if (c.morpho) {
    await r(c.morpho.blue, "owner").then(v => ok(c.name, "Morpho Blue owner", v), e => no(c.name, `Morpho Blue ${c.morpho!.blue}`, e));
    for (const f of c.morpho.factories) await r(f, "isMetaMorpho", [c.usdc]).then(v => ok(c.name, "MetaMorpho factory", v), e => no(c.name, `MetaMorpho factory ${f}`, e));
  }
  for (const s of c.slipstream ?? []) {
    const code = await c.client.getCode({ address: s.npm, blockNumber: BigInt(s.from) }).catch(() => "old state not kept");
    const before = await c.client.getCode({ address: s.npm, blockNumber: BigInt(s.from - 1) }).catch(() => "old state not kept");
    await r(s.npm, "factory").then(v => (code && code !== "0x" && (!before || before === "0x") ? ok(c.name, `${s.protocol} positions, first block ${s.from}`, v) : no(c.name, `${s.protocol} ${s.npm}: first block ${s.from} is wrong`, `${String(code).slice(0, 20)} / ${String(before).slice(0, 20)}`)), e => no(c.name, `${s.protocol} positions ${s.npm}`, e));
  }
  if (c.maker) {
    const m = c.maker;
    const mk = parseAbi(["function proxies(address) view returns (address)", "function vat() view returns (address)", "function cdpi() view returns (uint256)", "function getCdpsAsc(address, address) view returns (uint256[], address[], bytes32[])", "function gem(bytes32) view returns (address)", "function live() view returns (uint256)"]);
    const q = (address: `0x${string}`, functionName: any, args: any[] = []) => c.client.readContract({ address, abi: mk, functionName, args } as any);
    const ETH_A = "0x4554482d41000000000000000000000000000000000000000000000000000000";
    await Promise.all([q(m.proxyRegistry, "proxies", [m.dai]), q(m.manager, "vat"), q(m.getCdps, "getCdpsAsc", [m.manager, m.dai]), q(m.vat, "live"), q(m.ilkRegistry, "gem", [ETH_A])]).then(
      v => (String(v[1]).toLowerCase() === m.vat.toLowerCase() && String(v[4]).toLowerCase() === c.wrapped.toLowerCase() ? ok(c.name, "Maker (registry, manager, vat, collateral list)", v[1]) : no(c.name, "Maker: the manager's vat or ETH-A's coin is not what the file says", v)),
      e => no(c.name, "Maker", e),
    );
  }
  if (c.pancakeV3) {
    const p = c.pancakeV3;
    await r(p.npm, "factory").then(v => (String(v).toLowerCase() === p.factory.toLowerCase() ? ok(c.name, "PancakeSwap v3 positions", v) : no(c.name, "PancakeSwap v3: the positions contract names another factory", v)), e => no(c.name, "PancakeSwap v3 positions", e));
    await r(p.chef, "nonfungiblePositionManager").then(v => (String(v).toLowerCase() === p.npm.toLowerCase() ? ok(c.name, "PancakeSwap v3 farm", v) : no(c.name, "PancakeSwap v3: the farm names another positions contract", v)), e => no(c.name, "PancakeSwap v3 farm", e));
  }
  if (c.uniV3) {
    await r(c.uniV3.npm, "factory").then(v => (String(v).toLowerCase() === c.uniV3!.factory.toLowerCase() ? ok(c.name, "Uniswap v3 positions", v) : no(c.name, "Uniswap v3: the positions contract names another factory", v)), e => no(c.name, "Uniswap v3 positions", e));
    await r(c.uniV3.factory, "feeAmountTickSpacing", [3000]).then(v => ok(c.name, "Uniswap v3 factory", v), e => no(c.name, "Uniswap v3 factory", e));
  }
}
console.log(bad ? `${bad} wrong` : "all right");
process.exit(bad ? 1 : 0);
