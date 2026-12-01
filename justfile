set dotenv-load := true
set shell := ["bash", "-euo", "pipefail", "-c"]

rpc := env("KUB_TESTNET_RPC_URL", "https://rpc-testnet.bitkubchain.io")
verifier_url := env("KUBSCAN_API_URL", "https://testnet.kubscan.com/api")

# Local chain (anvil). The mnemonic is anvil's public, documented default: these accounts
# are known to everyone and must never be used on a real network.
anvil_mnemonic := "test test test test test test test test test test test junk"
anvil_rpc := "http://127.0.0.1:8545"
# With that mnemonic and a fresh chain the deploy script always lands on these addresses.
anvil_usdt := "0x5FbDB2315678afecb367f032d93F642f64180aa3"
anvil_levels := "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512"
anvil_vault := "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0"

default:
    @just --list

# Install JS dependencies
setup:
    pnpm install

# Build the engine to WASM for the web app
build-wasm:
    wasm-pack build crates/engine --target web --out-dir ../../web/src/engine-wasm --features wasm

# Run server + web dev server together
dev: build-wasm
    trap 'kill 0' EXIT; cargo run -p beatmint-server & pnpm --filter web dev & wait

# Local chain for development: anvil + contracts + 100 MockUSDT for test wallets 1-3.
# Account 0 deploys, account 9 is the score signer. Stays in the foreground; Ctrl+C stops it.
chain:
    #!/usr/bin/env bash
    set -euo pipefail
    anvil --chain-id 31337 --mnemonic "{{anvil_mnemonic}}" --silent &
    trap 'kill %1 2>/dev/null' EXIT
    until cast chain-id --rpc-url {{anvil_rpc}} >/dev/null 2>&1; do sleep 0.2; done
    key() { cast wallet private-key "{{anvil_mnemonic}}" "$1"; }
    # Start from a clean environment so testnet addresses from .env are not reused here.
    (cd contracts && env -u MOCK_USDT_ADDRESS -u LEVEL_NFT_ADDRESS -u ARCADE_VAULT_ADDRESS -u PLAY_FEE \
        DEPLOYER_PRIVATE_KEY="$(key 0)" SCORE_SIGNER_PRIVATE_KEY="$(key 9)" \
        MIN_ROUND_DURATION="${ANVIL_MIN_ROUND_DURATION:-60}" \
        forge script script/Deploy.s.sol --rpc-url {{anvil_rpc}} --broadcast --legacy 2>&1 | grep -E "ADDRESS=|score signer|Error" )
    for index in 1 2 3; do
        cast send {{anvil_usdt}} "faucet()" --private-key "$(key $index)" --rpc-url {{anvil_rpc}} --legacy >/dev/null
        echo "test wallet $index: $(cast wallet address --private-key "$(key $index)") has 100 USDT"
    done
    echo "anvil is running on {{anvil_rpc}} (chain 31337). Next: just dev-local"
    wait

# Server + web against the local chain started by `just chain`
dev-local: build-wasm
    #!/usr/bin/env bash
    set -euo pipefail
    trap 'kill 0' EXIT
    export RPC_URL={{anvil_rpc}} CHAIN_ID=31337 EXPLORER_URL= PORT=8787
    export MOCK_USDT_ADDRESS={{anvil_usdt}} LEVEL_NFT_ADDRESS={{anvil_levels}} ARCADE_VAULT_ADDRESS={{anvil_vault}}
    export SCORE_SIGNER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 9)"
    export DATA_DIR=./data/anvil PUBLIC_BASE_URL=http://localhost:5173
    cargo run -p beatmint-server &
    pnpm --filter web dev --port 5173 --strictPort &
    wait

# Demo-day mode: production web build (offline cache, /api proxied) on :4173 plus the server.
# Reads contract addresses and keys from .env.
preview: build-wasm
    pnpm --filter web build
    trap 'kill 0' EXIT; cargo run --release -p beatmint-server & pnpm --filter web exec vite preview --port 4173 --strictPort & wait

# Run every test suite
test: test-rust test-contracts test-web

test-rust:
    cargo test --workspace

test-contracts:
    cd contracts && forge test

test-web: build-wasm
    pnpm --filter web test
    pnpm --filter web build

# Score onset detection against DTXMania drum charts in fixtures/dtx/ (add --sweep to grid-search parameters)
bench *args:
    cargo run --release -q -p beatmint-bench -- fixtures/dtx {{args}}

# Deploy contracts to KUB Testnet (legacy tx: KUB has no EIP-1559) and verify on KubScan
deploy:
    cd contracts && forge script script/Deploy.s.sol --rpc-url {{rpc}} --broadcast --legacy --slow \
        --verify --verifier blockscout --verifier-url {{verifier_url}}

# Simulate the deployment without sending transactions
deploy-dry:
    cd contracts && forge script script/Deploy.s.sol --rpc-url {{rpc}} --legacy
