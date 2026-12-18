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
| Uniswap V4 pool positions | the same four | the NFTs ever sent to it that it still owns; fees from the pool's own fee count |
| PancakeSwap V3 | Ethereum, Base, Arbitrum | as Uniswap V3, plus the NFTs it has farming |
| Aerodrome, Velodrome (Slipstream) | the same four | the NFTs it holds, and the ones every gauge holds for it |
| Aave V4 | Ethereum | every reserve of every spoke the hubs list: supplied and owed |
| Maker vaults | Ethereum | its vaults, and those of its DSProxy |
| Interfold | Ethereum | node bonds, locked FOLD, and locks on their way out |
| EigenLayer | Ethereum | restaked coins and ETH, and withdrawals still waiting |
| Sky staking | Ethereum | the SKY in each of the wallet's urns, what is borrowed against it, the reward waiting |
| Convex, Aura | Ethereum | by shape: a rewards contract's stake is the pool share its booster names |
| Vote locks (Curve's, and NFT locks like Aerodrome's and Velodrome's) | the same four | by shape: what `locked()` says, in the coin `token()` names |
| Any token it holds that is a share of something | the same four | every token ever sent to it, kept when the token itself proves what it is worth: vaults, pool shares, gauges, Aave V2 and its copies (deposits and debts) |
| Any contract that remembers the wallet | the same four | see below |

Positions in a contract whose `owner()` is the wallet (a DSProxy, an app's position manager) are read too.

### Protocols nobody here has heard of

A staking contract, a lock or a farm gives the wallet no token. But it names the wallet in an event when the
wallet comes in. So the wallet's history is searched for every event that names it, whatever the event is, and each
contract that sent one is asked the questions such contracts answer: `stakedBalance(wallet)`, `deposits(wallet)`,
`locked(wallet)`, `userInfo(wallet)` and some forty more (`src/probe.ts`). An answer counts only when the wallet
really went there itself, the coin is known, and the contract holds that much of it (or the wallet sent it that
much). A new protocol built the usual way shows up with no code written for it.

Not read yet: Curve's vote lock on other networks, Fluid vaults, Pendle, Liquity troves, private deposits (Aztec).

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
against ETH or USDC, when that side of the pool holds $5,000 or more; then the same in Uniswap V4; then in two-coin
pools of the older kind (Uniswap V2, Sushi, Aerodrome, Velodrome). Morpho collateral with no price (a Pendle PT)
is worth what its market's oracle says. A coin with no price counts for nothing.

## Tested against Zerion

`test/score.ts` reads the 91 wallets in `test/wallets.json` (well-known people and active traders) both ways: how
many of the dollars Zerion shows do we find, coin by coin, whatever the protocol is called?

On 2026-12-18, the 90 besides the biggest (whose history alone takes an hour on a node that is not yours): **91%**
($4.64M of $5.08M). 21 of the 44 wallets with $100 or more are at 90% or better; the small ones miss on old and
rare protocols (Bancor, Hedgey, Metric, Fluid and the like). Four wallets picked from recent blocks: 100%.

Zerion is not the truth. It keeps a rebalancer's closed pool positions for weeks: $5.9M of its rows on these
wallets are gone on the chain (the NFT burned or empty, the gauge holding nothing, the Morpho deposit taken out, the Aave balance since changed).
The score leaves out only what the chain itself says is gone; what cannot be asked counts as a miss.

`test/compare.ts` compares the dollars for each network and protocol, line by line.

    source test/env.sh          # needs ALCHEMY_API_KEY, or set RPC_URL_… yourself
    node test/addresses.ts      # every address in data/protocols.json, checked on the chain
    ZERION_API_KEY=… node test/compare.ts

## Add a protocol

Its addresses go in `data/protocols.json` (and a check in `test/addresses.ts`), its reader in `src/` beside
`aave.ts`, and its name in `READERS` (`src/positions.ts`). Then run the comparison.
