import { pad, parseAbi, toEventSelector } from "viem";
import { type ChainCfg, logs } from "./chains.ts";
import { prices } from "./price.ts";
import { keep, seen } from "./state.ts";
import { meta, units } from "./tokens.ts";
import type { Found, Part } from "./types.ts";

/**
 * Morpho: its vaults (MetaMorpho) and its markets (Morpho Blue).
 *
 * Neither can be listed for a wallet by asking the contracts, so its history is searched, once, then only the new
 * blocks (src/state.ts):
 *   markets: Morpho Blue's Supply, SupplyCollateral and Borrow events made for this wallet
 *   vaults:  every Deposit (ERC-4626) made for this wallet, on any contract; kept if Morpho's factory says the
 *            contract is one of its vaults. (A vault share it was only sent, never deposited for, is not found.)
 * Then the live numbers: its shares of each, turned into coins.
 */
type A = `0x${string}`;
const SUPPLY = toEventSelector("Supply(bytes32,address,address,uint256,uint256)");
const COLLATERAL = toEventSelector("SupplyCollateral(bytes32,address,address,uint256)");
const BORROW = toEventSelector("Borrow(bytes32,address,address,address,uint256,uint256)");
const DEPOSIT = toEventSelector("Deposit(address,address,uint256,uint256)");
const abi = parseAbi([
  "function isMetaMorpho(address) view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function asset() view returns (address)",
  "function name() view returns (string)",
  "function position(bytes32, address) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
  "function price() view returns (uint256)",
]);
const running = new Map<string, Promise<{ markets: string[]; vaults: string[] }>>();

function search(c: ChainCfg, wallet: A) {
  const k = `${c.id}:${wallet.toLowerCase()}`;
  let p = running.get(k);
  if (!p)
    running.set(
      k,
      (p = (async () => {
        const m = c.morpho!;
        const was = seen(k);
        const head = await c.client.getBlockNumber();
        const from = BigInt(Math.max(was.to + 1, m.from));
        if (from > head) return was;
        const me = pad(wallet).toLowerCase();
        const [a, b, d] = await Promise.all([
          logs(c, { address: m.blue, topics: [[SUPPLY, COLLATERAL], null, null, me] }, from, head),
          logs(c, { address: m.blue, topics: [BORROW, null, me] }, from, head),
          logs(c, { topics: [DEPOSIT, null, me] }, from, head),
        ]);
        const markets = new Set([...was.markets, ...[...a, ...b].map(l => l.topics[1])]);
        const cands = [...new Set(d.map(l => l.address.toLowerCase() as A))].filter(v => !was.vaults.includes(v));
        const is = await c.client.multicall({ contracts: cands.flatMap(v => m.factories.map(address => ({ address, abi, functionName: "isMetaMorpho", args: [v] }) as const)) });
        const vaults = new Set([...was.vaults, ...cands.filter((_, i) => m.factories.some((_, f) => is[i * m.factories.length + f].result === true))]);
        const now = { to: Number(head), markets: [...markets], vaults: [...vaults] };
        keep(k, now);
        return now;
      })().finally(() => running.delete(k))),
    );
  return p;
}

export async function morpho(c: ChainCfg, wallet: A): Promise<Found[]> {
  const m = c.morpho;
  if (!m) return [];
  const { markets, vaults } = await search(c, wallet);
  const out: Found[] = [];

  // vaults: shares → coins
  if (vaults.length) {
    const bal = await c.client.multicall({ contracts: vaults.map(v => ({ address: v as A, abi, functionName: "balanceOf", args: [wallet] }) as const), allowFailure: false });
    const live = vaults.map((v, i) => ({ v: v as A, shares: bal[i] })).filter(x => x.shares > 0n);
    const r = await c.client.multicall({
      contracts: live.flatMap(x => [{ address: x.v, abi, functionName: "convertToAssets", args: [x.shares] }, { address: x.v, abi, functionName: "asset" }, { address: x.v, abi, functionName: "name" }] as const),
      allowFailure: false,
    });
    const rows = live.map((x, i) => ({ ...x, assets: r[i * 3] as bigint, asset: r[i * 3 + 1] as A, name: r[i * 3 + 2] as string }));
    const toks = [...new Set(rows.map(x => x.asset))];
    const [mt, px] = await Promise.all([meta(c, toks), prices(c, toks)]);
    for (const x of rows) {
      const t = mt.get(x.asset.toLowerCase());
      if (!t) continue;
      const amount = units(x.assets, t.decimals);
      out.push({
        id: `morpho:${c.id}:${x.v}`,
        chainId: c.id,
        name: x.name,
        protocol: "Morpho",
        parts: [{ type: "deposit", token: x.asset, symbol: t.symbol, amount, usd: amount * (px.get(x.asset.toLowerCase()) ?? 0) }],
        receipts: [x.v],
        url: "https://app.morpho.org",
      });
    }
  }

  // markets: supply and borrow shares → coins (a market's totals plus Morpho's virtual 1 coin and 1e6 shares);
  // interest since the market's last update isn't counted
  if (markets.length) {
    const ids = markets as A[];
    const r = await c.client.multicall({
      contracts: ids.flatMap(id => [{ address: m.blue, abi, functionName: "position", args: [id, wallet] }, { address: m.blue, abi, functionName: "market", args: [id] }, { address: m.blue, abi, functionName: "idToMarketParams", args: [id] }] as const),
      allowFailure: false,
    });
    const rows = ids
      .map((id, i) => {
        const [supplyShares, borrowShares, collateral] = r[i * 3] as readonly [bigint, bigint, bigint];
        const [tsa, tss, tba, tbs] = r[i * 3 + 1] as readonly bigint[];
        const [loan, coll, oracle] = r[i * 3 + 2] as readonly A[];
        return { id, loan, coll, oracle, supplied: (supplyShares * (tsa + 1n)) / (tss + 1_000_000n), borrowed: (borrowShares * (tba + 1n) + tbs + 999_999n) / (tbs + 1_000_000n), collateral };
      })
      .filter(x => x.supplied > 0n || x.borrowed > 0n || x.collateral > 0n);
    const toks = [...new Set(rows.flatMap(x => [x.loan, x.coll]))].filter(t => !/^0x0+$/.test(t));
    const [mt, px, op] = await Promise.all([
      meta(c, toks),
      prices(c, toks),
      c.client.multicall({ contracts: rows.map(x => ({ address: x.oracle, abi, functionName: "price" }) as const) }),
    ]);
    rows.forEach((x, i) => {
      const part = (type: Part["type"], token: A, v: bigint): Part[] => {
        const t = mt.get(token.toLowerCase());
        if (!t || v === 0n) return [];
        const amount = units(v, t.decimals);
        return [{ type, token, symbol: t.symbol, amount, usd: amount * (px.get(token.toLowerCase()) ?? 0) }];
      };
      const collateral = part("deposit", x.coll, x.collateral);
      // collateral with no price of its own (a Pendle PT, a vault share): the market's oracle says what it is worth
      // in the coin lent (1e36 scale), which is the price the market itself lends against
      const lm = mt.get(x.loan.toLowerCase());
      if (collateral[0] && !collateral[0].usd && lm && op[i].status === "success")
        collateral[0].usd = units((x.collateral * (op[i].result as bigint)) / 10n ** 36n, lm.decimals) * (px.get(x.loan.toLowerCase()) ?? 0);
      out.push({
        id: `morpho-blue:${c.id}:${x.id}`,
        chainId: c.id,
        name: "Morpho Blue Lending",
        protocol: "Morpho Blue",
        parts: [...part("deposit", x.loan, x.supplied), ...collateral, ...part("loan", x.loan, x.borrowed)],
        receipts: [],
        url: "https://app.morpho.org",
      });
    });
  }
  return out;
}
