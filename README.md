# iw-positions

A wallet's DeFi positions, read from your own Ethereum node. No Zerion, no API keys.

Made for [Instant Wallet](https://github.com/clawdbotatg/instant-wallet): it gives the same JSON as the wallet's
`/api/positions`, so the wallet only needs its address (`POSITIONS_URL`). Any wallet can use it. MIT.

## What it reads

| Protocol | Networks | How |
|---|---|---|
| Aave V3 (its Core, Lido and EtherFi markets), Spark | Ethereum, Base, Arbitrum, Optimism | the wallet's balance of every deposit and debt token; dollars from Aave's oracle |
| Compound V3 | the same four | each market: lent, collateral, borrowed |
| Morpho vaults, Morpho Blue markets | the same four | the wallet's history is searched once for its markets and vaults, then only new blocks |
| Uniswap V3 pool positions | the same four | the NFTs it holds: the two coins at the pool's price, and the fees waiting |

Not read yet: Aerodrome and Velodrome, Uniswap V4, Aave V2 and V4, Curve, PancakeSwap, staking (stETH, cbETH and
rETH are coins: the indexer shows them), and a Uniswap position held for the wallet by another contract.

## Run it

Node 22.18 or newer.

    npm install
    RPC_URL_1=http://127.0.0.1:8545 npm start

One `RPC_URL_<chainId>` for each network you have a node for (1, 8453, 42161, 10). It listens on
`http://127.0.0.1:4200` (`POSITIONS_PORT`). Beside an iw-indexer (`INDEXER_URL`), it also uses the nodes set in
Instant Wallet's Settings, which the indexer keeps.

    GET /positions?address=0x…          { positions: [...], failed?: [...] }
    GET /positions?address=0x…&fresh=1  ask again now (answers are kept a minute)
    GET /status                         the networks and what is read on each

A position: `{ id, chainId, name, protocol, type, usd, tokens, receipts, url, parts }`. `usd` counts loans against
it. `receipts` are the tokens the wallet holds for it (an Aave aToken), so a wallet can leave them out of its coin
list. `parts` is each coin in it. `failed` names any reader that didn't answer: a list with a hole says so.

The Morpho search needs a node that can search its whole history for logs (an archive node, or any node that keeps
old logs). What it finds is kept in `state.json` (`STATE`).

## Prices

From the chain, in this order: Aave's oracle on that network; your
[iw-indexer](https://github.com/clawdbotatg/iw-indexer) if `INDEXER_URL` is set; the coin's deepest Uniswap V3 pool
against ETH or USDC, when that side of the pool holds $5,000 or more. Morpho collateral with no price (a Pendle PT)
is worth what its market's oracle says. A coin with no price counts for nothing.

## Tested against Zerion

`test/compare.ts` reads the 91 wallets in `test/wallets.json` (well-known people and active traders) both ways and
compares the dollars for each network and protocol. On 2026-12-12, on the protocols above:

- 47 lines agree (within 2% or $2), 11 differ.
- 6 of the 11: Zerion's rows were days old. Aave's own total for the wallet, asked of a public node, matched ours.
- 4: Uniswap positions held by another contract for the wallet. We don't read those.
- 1: a coin whose only pool is too thin for a price.

These protocols hold 28% of the dollars Zerion shows on those wallets. Most of the rest is Aerodrome.

    source test/env.sh          # needs ALCHEMY_API_KEY, or set RPC_URL_… yourself
    node test/addresses.ts      # every address in data/protocols.json, checked on the chain
    ZERION_API_KEY=… node test/compare.ts

## Add a protocol

Its addresses go in `data/protocols.json` (and a check in `test/addresses.ts`), its reader in `src/` beside
`aave.ts`, and its name in `READERS` (`src/positions.ts`). Then run the comparison.
