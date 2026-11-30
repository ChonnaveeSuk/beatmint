# BeatMint

Type a prompt → AI composes a song → it becomes a 4-lane rhythm level → mint it as an NFT on KUB Chain.

## Layout
- `crates/engine` — Rust beatmap generator + judgement (native and WASM)
- `crates/server` — Axum API (LLM, ElevenLabs, EIP-712 score signing)
- `web` — React + Vite + PixiJS client
- `contracts` — Foundry (LevelNFT, ArcadeVault, MockUSDT)

## Commands
```
cp .env.example .env   # then fill in keys
just setup             # install JS deps
just dev               # server + web
just test              # cargo test + forge test + web build
just deploy            # deploy to KUB Testnet (chain 25925) and verify
```

Requires: Rust (with `wasm32-unknown-unknown`), wasm-pack, just, Foundry, Node + pnpm.
