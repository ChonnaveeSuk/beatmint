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
just preview           # production build with offline cache, as used on demo day
just test              # cargo test + forge test + web tests and build
just deploy            # deploy to KUB Testnet (chain 25925) and verify
just bench             # score onset detection against drum charts in fixtures/dtx/
```

Requires: Rust (with `wasm32-unknown-unknown`), wasm-pack, just, Foundry, Node + pnpm.

## KUB Testnet RPC
docs.kubchain.com lists `https://rpc-testnet.kubchain.io`, but that host has no DNS record yet
(checked 2026-12-01). The default here is `https://rpc-testnet.bitkubchain.io`, which answers with
chain ID 25925. Override it with `KUB_TESTNET_RPC_URL` in `.env`.

## Beatmap benchmark
`just bench` compares detected onsets with the drum notes of DTXMania charts (±50 ms) and checks the
estimated tempo. Put each song in `fixtures/dtx/<song>/` with its `.dtx` file and backing track; the
folder is git-ignored. Needs `ffmpeg` on PATH. `just bench --sweep` grid-searches the onset parameters.

## Demo day
See [docs/DEMO_CHECKLIST.md](docs/DEMO_CHECKLIST.md) for the pre-stage checks, backup levels and what to do when a part fails.
