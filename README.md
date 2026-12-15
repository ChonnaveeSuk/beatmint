# BeatMint

Type a prompt → AI composes a song → it becomes a 4-lane rhythm level → mint it as an NFT on KUB Chain.

## KUB Mainnet (chain 96)
Play it: scan the QR at https://beatmint.party on a phone. No wallet, no gas coin and no sign-up are needed.

| | Address | |
|---|---|---|
| LevelNFT | [`0x32db998a6c626B9236ee136fE144093D7e432CCA`](https://www.kubscan.com/address/0x32db998a6c626B9236ee136fE144093D7e432CCA) | ours, verified on KubScan |
| ArcadeVault | [`0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3`](https://www.kubscan.com/address/0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3) | ours, verified on KubScan |
| USDT | [`0x21CdC3706B8C7B1836Df0E533Dd884069521350B`](https://www.kubscan.com/address/0x21CdC3706B8C7B1836Df0E533Dd884069521350B) | Bridged Tether USD (6 decimals), not ours; the address is from the organisers' DeFi Master kit |

- **Play fee**: 0.001 USDT a round (`playFee` = 1000). The system pays it for the player: the relayer calls `playFor` with the player's EIP-712 signature, and pays the gas too. The vault splits each fee 70% to the level's creator and 30% to the level's prize pool.
- **Free rounds**: 2 for each guest (`SPONSORED_PLAYS_PER_GUEST` on the live server; 3 when it is not set). After that the page says the free rounds are used up.
- **Prizes** are real USDT, sent on chain to the player's own (guest) wallet.
- **Solana devnet mirror**: every mint and every closed round on KUB is also written to Solana devnet as a memo (see "Cross-chain mirror" below).
- **AI**: the song's brief and the boss are asked of Claude, then Tencent Hy4 (through OpenRouter), then Gemini; an answer whose spoken Thai has Latin, Chinese or Japanese letters is refused and the next model is asked. ElevenLabs makes the music, the boss's voice and the sound effects.
- The record of the deployment is `deployments/mainnet.json`.

## Deployed
- **Game**: BeatMint, live at https://beatmint.party
- **Network**: KUB Mainnet, chain 96. Explorer: https://www.kubscan.com
- **LevelNFT**: [`0x32db998a6c626B9236ee136fE144093D7e432CCA`](https://www.kubscan.com/address/0x32db998a6c626B9236ee136fE144093D7e432CCA)
- **ArcadeVault**: [`0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3`](https://www.kubscan.com/address/0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3)
- **USDT** (Bridged Tether USD, not ours): [`0x21CdC3706B8C7B1836Df0E533Dd884069521350B`](https://www.kubscan.com/address/0x21CdC3706B8C7B1836Df0E533Dd884069521350B)
- **1 to 14 Dec 2026**: built and tested on KUB Testnet (chain 25925); those deployments are in `docs/DEPLOYMENTS.md`.
- **15 Dec 2026, the event day**: deployed to KUB Mainnet (`deployments/mainnet.json`), with real USDT, the relayer that pays the play fee, the Solana devnet mirror and Tencent Hy4.
- A full round on mainnet: [play](https://www.kubscan.com/tx/0x55bab5d3556cc089a4e3fa9d7d5ba846a4be91ae6ab6ce69e3f06fab25883c68), [score](https://www.kubscan.com/tx/0x14a4e695373f1cabf73796e25e5ad8fa82e6daf167f1c546b85b421d905cd337), [round closed](https://www.kubscan.com/tx/0x577c3789784a05bdd584df93cd9f13f956fed4eeb1f51266ede7931a776d2039), [prize claimed in USDT](https://www.kubscan.com/tx/0x9d1b2ed35db7cc05a732533ec2b06d45045753a4a750b6bf3859e335eccc68af).

Everything below about MockUSDT and the faucet is the testnet (chain 25925) and the local chain only: on mainnet there is no mock token and no faucet.

## Layout
- `crates/engine` — Rust beatmap generator + judgement (native and WASM)
- `crates/server` — Axum API (LLM, ElevenLabs, EIP-712 score signing)
- `web` — React + Vite + PixiJS client
- `contracts` — Foundry (LevelNFT, ArcadeVault; MockUSDT for the testnet and the local chain)

## Commands
```
cp .env.example .env   # then fill in keys
just setup             # install JS deps
just dev               # server + web
just chain             # local chain: anvil + contracts + 100 MockUSDT for three test wallets
just dev-local         # server + web against that local chain (run in a second terminal)
just preview           # demo-day mode: production build with offline cache + server
just test              # cargo test + forge test + web tests and build
just e2e               # whole flow in a headless browser on a fresh local chain (mint → withdraw)
just load              # 50 guests join, pay, play and submit at once on a fresh local chain
just party             # local chain stack reachable from phones on the same Wi-Fi; open /#/host
just tunnel local       # the same on a public HTTPS address (Cloudflare quick tunnel); `just tunnel` uses .env
just tunnel-check       # with a tunnel running: checks the public address in a headless browser
just tunnel-named       # the product at https://beatmint.party (after `just tunnel-setup`, once)
just tunnel-timing      # times the page, the WASM and a level's song through the public address
just build-release      # server binary + web/dist, ready to run anywhere (see Dockerfile, docs/HOSTING.md)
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

## Local chain (no API keys, no testnet)
`just chain` starts anvil, deploys the three contracts and gives test wallets 1-3 100 MockUSDT each. `just dev-local` then runs the server and the web app against it; open http://localhost:5173 and press "ใช้ wallet ทดสอบ (anvil)". The account menu switches between the three test wallets, so one browser can be creator and player.

The anvil mnemonic in the `justfile` is the public default that ships with Foundry. Those accounts are known to everyone: never send them real funds or use them on another network. `ANVIL_MIN_ROUND_DURATION=0 just chain` lets a round be closed immediately.

Flow that was walked through in a browser on anvil: use the demo track → MINT → switch to wallet 2 → PAY TO PLAY → play → submit score → switch to wallet 1 → close round → wallet 2 claims → wallet 1 withdraws. End state: vault balance 0, creator +0.7 USDT, player −1 +0.3 USDT.

`just e2e` starts both of those itself (ports 8545, 8787 and 5173 must be free) and walks mint → pay → play → submit → close round → claim → withdraw in headless Chromium, then checks the USDT balances and the fee of every transaction. First run: `pnpm --filter web exec playwright install chromium`.

## Songs from prompts (mock)
With `MOCK_AI=1` (the default under `just dev-local` and `just e2e`) the server answers `POST /api/songs {prompt}` with a stream of events (`status` planning → composing, then `done`) and serves the result at `GET /api/songs/{id}/audio`; `POST /api/commentary {title, summary}` returns one line about a run. Both use stand-ins built into the server: a synthesised test loop and canned lines, no API key, nothing called outside. The real model and ElevenLabs are not connected yet; without `MOCK_AI` these endpoints answer 503 `ai_not_configured` and the prompt box is hidden.

## Guest play and the relayer
With `RELAYER_PRIVATE_KEY` set, a visitor with no wallet gets a throwaway one made in the browser (kept in localStorage) and can pay, play, submit and claim without any gas coin: they sign EIP-712 messages and the server sends the transactions. The relayer can only make five calls, each to this deployment's own contracts: `faucetTo` and `permit` on MockUSDT (testnet and local chain only; on mainnet the relayer pays the fee itself with `playFor`), `payToPlayFor`, `submitScoreFor` and `claimPrizeFor` on the vault. Every call is simulated first, so a request that would revert costs nothing, and each guest is limited to `RELAYER_MAX_TX_PER_MINUTE` transactions. `GET /api/relayer` reports the relayer's balance. Minting, closing a round and withdrawing still need a real wallet. The guest key is readable by anything running on the page: it is for test tokens only.

## Party mode
`/#/host` lists levels; `/#/host/12` is the screen for a projector: a QR code to the level and the round's leaderboard, re-read from the chain every two seconds, plus the relayer's gas balance. Phones that scan the code play as guests with four on-screen lanes (multi-touch). Open the host screen by the machine's network address, not `localhost`, so the QR code is reachable. `just load` measures the server with 50 simultaneous guests; `ANVIL_BLOCK_TIME=2 just load` does it on a chain with real block times.

## Cross-chain mirror (Solana devnet)
Off by default. With `SOLANA_MIRROR=1` every level minted and every round closed on KUB is also written to Solana devnet as a Memo transaction: `{"app":"beatmint","event":"mint|close","kubChain":…,"kubTx":"0x…","levelId":…,"beatmapHash":"0x…","winner":"0x…","prize":"…"}` (`winner` and `prize` are null for a mint; the prize is in USDT base units). The host screen and the level page then show a Solscan link beside the KubScan one. `just solana-keygen` makes the wallet in `data/solana-devnet.json` (git-ignored, never in `.env`) and prints its public key; devnet's RPC faucet is closed, so fund it at https://faucet.solana.com. `just solana-balance` shows what it holds, `just solana-smoke` sends one test memo. The memos are sent in the background (`crates/server/src/solana.rs`): three tries, then one more every minute (ten at most, kept in memory, each with a line in the log), and nothing on KUB ever waits for them; any cluster but devnet is refused. Transactions the server sends itself (`/host`) are mirrored from their receipts; one sent from a browser wallet is named to `POST /api/solana/mirror {txHash}`, and the server reads its receipt from KUB before mirroring it, once. `GET /api/solana/level/{id}` lists a level's memos.

## Transaction fees
The web app reads the gas price and base fee just before each transaction and offers 20% more (`web/src/chain/fees.ts`). `TX_TYPE=legacy` sends legacy transactions and is the default on KUB testnet and mainnet; `TX_TYPE=auto` sends EIP-1559 ones where the chain has a base fee and is the default elsewhere (local anvil). `TX_TYPE=legacy just e2e` tests the legacy path.

## Server
- `PUT /api/levels/{hash}/beatmap`, `PUT /api/levels/{hash}/audio`: the creator's browser stores the level; the hash in the path must be the beatmap's own hash.
- `GET /api/levels/{hash}/metadata.json | beatmap.json | audio`: what the token URI and other players load.
- `POST /api/scores`: replays the input log with the engine and signs the result (EIP-712) for `ArcadeVault.submitScore`. Refused: AUTO PLAY or debug runs, runs timed too exactly to be human, plays that are not the caller's, already scored, or from a closed round. One run is signed per paid play.
- `GET /api/config`: contract addresses and RPC for the browser. Chain features stay hidden in the web app until the three contract addresses and `SCORE_SIGNER_PRIVATE_KEY` are set.
