# For the tests: the four networks from one Alchemy key (ALCHEMY_API_KEY), unless RPC_URL_<chainId> is already set.
# `source test/env.sh`
: "${ALCHEMY_API_KEY:?set ALCHEMY_API_KEY, or RPC_URL_1 and the others yourself}"
export RPC_URL_1="${RPC_URL_1:-https://eth-mainnet.g.alchemy.com/v2/$ALCHEMY_API_KEY}"
export RPC_URL_8453="${RPC_URL_8453:-https://base-mainnet.g.alchemy.com/v2/$ALCHEMY_API_KEY}"
export RPC_URL_42161="${RPC_URL_42161:-https://arb-mainnet.g.alchemy.com/v2/$ALCHEMY_API_KEY}"
export RPC_URL_10="${RPC_URL_10:-https://opt-mainnet.g.alchemy.com/v2/$ALCHEMY_API_KEY}"
