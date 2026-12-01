set dotenv-load := true
set shell := ["bash", "-euo", "pipefail", "-c"]

rpc := env("KUB_TESTNET_RPC_URL", "https://rpc-testnet.bitkubchain.io")
verifier_url := env("KUBSCAN_API_URL", "https://testnet.kubscan.com/api")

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

# Build the web app and serve the production build (with the offline service worker) on :4173
preview: build-wasm
    pnpm --filter web build
    pnpm --filter web exec vite preview --port 4173 --strictPort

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
