set dotenv-load := true
set shell := ["bash", "-euo", "pipefail", "-c"]

# Tools installed in the home folder are found even when the shell's PATH does not list them
# (Foundry installs to ~/.foundry/bin, rustup to ~/.cargo/bin).
export PATH := env("HOME") + "/.foundry/bin:" + env("HOME") + "/.cargo/bin:" + env("PATH")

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

# Checks that every tool the other commands need is installed, and says how to get what is missing.
doctor:
    #!/usr/bin/env bash
    missing=0
    check() { # name, required|optional, version command, how to install
        if out="$(bash -c "$3" 2>/dev/null | head -1)" && [ -n "$out" ]; then
            printf '  ok       %-12s %s\n' "$1" "$out"
        elif [ "$2" = required ]; then
            printf '  MISSING  %-12s %s\n' "$1" "$4"; missing=1
        else
            printf '  absent   %-12s (optional) %s\n' "$1" "$4"
        fi
    }
    foundry="curl -L https://foundry.paradigm.xyz | bash, then ~/.foundry/bin/foundryup"
    check cargo       required "cargo --version"       "curl https://sh.rustup.rs -sSf | sh"
    check wasm32      required "rustup target list --installed | grep wasm32-unknown-unknown" "rustup target add wasm32-unknown-unknown"
    check wasm-pack   required "wasm-pack --version"   "cargo install wasm-pack"
    check node        required "node --version"        "install Node 24 (for example with nvm)"
    check pnpm        required "pnpm --version"        "npm install -g pnpm"
    check forge       required "forge --version"       "$foundry"
    check cast        required "cast --version"        "$foundry"
    check anvil       required "anvil --version"       "$foundry"
    check node_modules required "ls web/node_modules/.bin/vite" "just setup"
    check chromium    optional "ls ~/.cache/ms-playwright | grep -m1 chromium" "for just e2e: pnpm --filter web exec playwright install chromium"
    check cloudflared optional "cloudflared --version" "for just tunnel: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
    check ffmpeg      optional "ffmpeg -version"       "for smaller song downloads on the server: sudo apt install ffmpeg"
    check docker      optional "docker version --format 'server {{{{.Server.Version}}'" "for the Dockerfile: start Docker Desktop and turn on Settings > Resources > WSL integration for this distro"
    if [ -f .env ]; then echo "  ok       .env         present (not read here)"; else echo "  absent   .env         copy .env.example to .env and fill it in"; fi
    # Only whether the names are there: the values are never read or shown.
    if grep -q '^HOST_PASSCODE=.' .env 2>/dev/null; then
        echo "  ok       HOST_PASSCODE set: /host asks for it"
    else
        echo "  WARNING  HOST_PASSCODE is not set in .env: the server keeps /host closed (players can still join and play)"
    fi
    if grep -q '^CREATOR_PRIVATE_KEY=.' .env 2>/dev/null; then
        echo "  ok       /host mints with CREATOR_PRIVATE_KEY"
    elif grep -q '^DEPLOYER_PRIVATE_KEY=.' .env 2>/dev/null; then
        echo "  ok       /host mints with DEPLOYER_PRIVATE_KEY (no CREATOR_PRIVATE_KEY)"
    else
        echo "  WARNING  no CREATOR_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY in .env: /host can only mint from a browser wallet"
    fi
    # Who may make levels, and how many. Not secrets: these are shown as they are set
    # (in .env or the shell); the server falls back to the same defaults.
    cooldown="${PUBLIC_SONG_COOLDOWN_SECS:-180}"; per_hour="${PUBLIC_SONGS_PER_HOUR:-20}"
    levels_per_hour="${PUBLIC_LEVELS_PER_HOUR:-20}"; levels_max_mb="${PUBLIC_LEVELS_MAX_MB:-2048}"
    case "${PUBLIC_CREATE:-1}" in
        1) echo "  ok       PUBLIC_CREATE=1: players make levels from the home screen" ;;
        0) echo "  ok       PUBLIC_CREATE=0: only /host makes levels; the home screen says so and POST /api/songs answers 403" ;;
        *) echo "  WARNING  PUBLIC_CREATE=${PUBLIC_CREATE} is neither 0 nor 1: the server will not start" ;;
    esac
    for pair in "PUBLIC_SONG_COOLDOWN_SECS=$cooldown" "PUBLIC_SONGS_PER_HOUR=$per_hour" "PUBLIC_LEVELS_PER_HOUR=$levels_per_hour" "PUBLIC_LEVELS_MAX_MB=$levels_max_mb"; do
        case "${pair#*=}" in ''|*[!0-9]*) echo "  WARNING  $pair is not a whole number: the server will not start" ;; esac
    done
    echo "  ok       PUBLIC_SONG_COOLDOWN_SECS=$cooldown: one new song per player (network address, guest wallet) every $cooldown s"
    echo "  ok       PUBLIC_SONGS_PER_HOUR=$per_hour: at most $per_hour new songs an hour from all players together (/host is not counted)"
    echo "  ok       PUBLIC_LEVELS_PER_HOUR=$levels_per_hour, PUBLIC_LEVELS_MAX_MB=$levels_max_mb: new levels stored per network address an hour, and until the levels take that many MB (/host is not counted)"
    [ "$missing" = 0 ] && echo "all required tools are installed" || { echo "install what is MISSING above, then run just doctor again"; exit 1; }

# tKUB held by the deployer, score signer and relayer wallets on KUB testnet. The addresses
# are worked out from the private keys in .env inside the script; keys are never printed.
# KUB_NETWORK=mainnet just balances shows the same wallets' KUB on KUB Mainnet.
balances:
    @cd web && node scripts/balances.mjs

# The Solana devnet wallet of the cross-chain mirror (SOLANA_MIRROR=1): makes the keypair in
# data/solana-devnet.json if there is none (data/ is git-ignored; an existing file is never
# replaced), prints its public key and nothing else of it, and asks the devnet faucet for 1 SOL.
solana-keygen:
    cargo run -q -p beatmint-server --bin beatmint-solana -- keygen

# The mirror wallet's public key and how much devnet SOL it holds (a memo costs 0.000005 SOL).
solana-balance:
    cargo run -q -p beatmint-server --bin beatmint-solana -- balance

# Sends one test memo to Solana devnet with the mirror's wallet and prints its Solscan link.
solana-smoke:
    cargo run -q -p beatmint-server --bin beatmint-solana -- smoke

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
    # A new chain starts play ids from 1 again, so score records from the last one must go.
    rm -rf ./data/anvil
    # ANVIL_BLOCK_TIME=5 mines a block every 5 seconds, like a real chain, instead of one per transaction.
    anvil --chain-id 31337 --mnemonic "{{anvil_mnemonic}}" --silent ${ANVIL_BLOCK_TIME:+--block-time $ANVIL_BLOCK_TIME} &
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
    # DEV_SERVER_PORT / DEV_WEB_PORT move it off the usual ports (for running beside `just preview`).
    web_port="${DEV_WEB_PORT:-5173}"
    export RPC_URL={{anvil_rpc}} CHAIN_ID=31337 EXPLORER_URL= PORT="${DEV_SERVER_PORT:-8787}"
    export MOCK_USDT_ADDRESS={{anvil_usdt}} LEVEL_NFT_ADDRESS={{anvil_levels}} ARCADE_VAULT_ADDRESS={{anvil_vault}}
    export SCORE_SIGNER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 9)"
    # Anvil account 8 pays gas for guests.
    export RELAYER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 8)"
    # Anvil account 7 mints the levels made from /host. Set here so that a testnet key from
    # .env is never used on the local chain.
    export CREATOR_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 7)"
    # /host stays closed without a passcode: HOST_PASSCODE from .env, or one for this run.
    [ -n "${HOST_PASSCODE:-}" ] || echo "HOST_PASSCODE is not set: /host is closed. Try: HOST_PASSCODE=local-host-1234 just dev-local"
    export DATA_DIR=./data/anvil PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-http://localhost:$web_port}"
    export TX_TYPE="${TX_TYPE:-auto}"
    # Browsers reach anvil through the web server, so phones on the Wi-Fi can use it too.
    export PUBLIC_RPC_URL=/rpc
    # No API keys locally: songs and commentary come from the server's stand-ins.
    export MOCK_AI="${MOCK_AI:-1}"
    cargo run -p beatmint-server &
    # BEATMINT_LAN=1 (set by `just party`) also listens on the network, not only on this machine.
    pnpm --filter web exec vite --port "$web_port" --strictPort ${BEATMINT_LAN:+--host} &
    wait

# Whole product in a headless browser on a fresh local chain: mint, pay, play, submit,
# close round, claim, withdraw. Needs ports 8545, 8787 and 5173 free (while `just preview` is
# running: DEV_SERVER_PORT=8797 DEV_WEB_PORT=5183 just e2e). First run:
# `pnpm --filter web exec playwright install chromium`. TX_TYPE=legacy just e2e tests legacy fees.
e2e *scripts="flow.mjs mobile.mjs": build-wasm
    #!/usr/bin/env bash
    set -uo pipefail
    mkdir -p target/tmp
    export DEV_SERVER_PORT="${DEV_SERVER_PORT:-8787}" DEV_WEB_PORT="${DEV_WEB_PORT:-5173}"
    export E2E_WEB_URL="http://localhost:$DEV_WEB_PORT" E2E_SERVER_URL="http://localhost:$DEV_SERVER_PORT"
    # The tests use a passcode of their own, never the one in .env.
    export HOST_PASSCODE=e2e-host-passcode
    # And the usual rules for players' levels, whatever .env says for the day of the show.
    export PUBLIC_CREATE=1 PUBLIC_SONG_COOLDOWN_SECS=180 PUBLIC_SONGS_PER_HOUR=20 PUBLIC_LEVELS_PER_HOUR=20 PUBLIC_LEVELS_MAX_MB=2048
    for port in 8545 "$DEV_SERVER_PORT" "$DEV_WEB_PORT"; do
        if (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; then
            echo "port $port is in use; stop whatever is running there first"; exit 1
        fi
    done
    pids=()
    # Each helper runs in its own process group so everything it started can be stopped together.
    cleanup() { for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null; done; }
    trap cleanup EXIT
    setsid just chain > target/tmp/e2e-chain.log 2>&1 &
    pids+=($!)
    for attempt in $(seq 1 120); do
        grep -q "anvil is running" target/tmp/e2e-chain.log 2>/dev/null && break
        sleep 0.5
    done
    grep -q "anvil is running" target/tmp/e2e-chain.log || { cat target/tmp/e2e-chain.log; exit 1; }
    setsid just dev-local > target/tmp/e2e-dev.log 2>&1 &
    pids+=($!)
    for attempt in $(seq 1 300); do
        curl -sf "$E2E_WEB_URL/api/config" >/dev/null 2>&1 && break
        sleep 1
    done
    curl -sf "$E2E_WEB_URL/api/config" >/dev/null || { tail -20 target/tmp/e2e-dev.log; exit 1; }
    # Every run keeps its output, so a failure that does not repeat can still be read afterwards.
    logs="$PWD/target/tmp/e2e-logs/$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$logs"
    ls -1dt target/tmp/e2e-logs/*/ 2>/dev/null | tail -n +31 | xargs -r rm -rf
    cd web
    for script in {{scripts}}; do
        node "e2e/$script" 2>&1 | tee "$logs/$script.log"
        if [ "${PIPESTATUS[0]}" -ne 0 ]; then
            cp ../target/tmp/e2e-chain.log ../target/tmp/e2e-dev.log "$logs/" 2>/dev/null
            cp e2e/failure*.png "$logs/" 2>/dev/null
            echo "e2e failed in $script (TX_TYPE=${TX_TYPE:-auto}); output, server logs and screenshots kept in $logs"
            exit 1
        fi
    done
    echo "e2e output kept in $logs"

# `just e2e` with boss mode on (as it is by default), plus the boss fight itself at projector and phone size (win
# and lose, rage phase, result screen), and the hit and miss effects (the same result with them on and off,
# key-to-sound time, sparks, the boss flinching and bursting), and a Boss Rush of three forms closed round by round
# from the host screen, and the second round of effects (Minty clear of the notes at five screen sizes, the combo
# lights and fever frame by frame, the "ลูกเล่น" button, the buzz on a hit). Writes docs/screenshots/boss-*.png,
# docs/qa/juice/ and docs/qa/rush/.
e2e-boss:
    BOSS_MODE=1 BOSS_TIERS=3 RAID_PARTY_SIZE=4 just e2e flow.mjs mobile.mjs boss.mjs host-forge.mjs juice.mjs rush.mjs juice2.mjs

# A local chain, the server (MOCK_AI) on :8797 and the web app on :5183, then `command` in web/.
# Runs beside `just preview`, but not beside `just e2e` or `just dev-local`: one anvil on :8545.
_with-stack +command: build-wasm
    #!/usr/bin/env bash
    set -uo pipefail
    for port in 8545 8797 5183; do
        if (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; then echo "port $port is in use; stop whatever is running there first"; exit 1; fi
    done
    mkdir -p target/tmp
    pids=()
    cleanup() { for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null; done; }
    trap cleanup EXIT
    setsid just chain > target/tmp/shots-chain.log 2>&1 &
    pids+=($!)
    for attempt in $(seq 1 120); do grep -q "anvil is running" target/tmp/shots-chain.log 2>/dev/null && break; sleep 0.5; done
    grep -q "anvil is running" target/tmp/shots-chain.log || { cat target/tmp/shots-chain.log; exit 1; }
    export RPC_URL={{anvil_rpc}} CHAIN_ID=31337 EXPLORER_URL= PORT=8797 PUBLIC_RPC_URL=/rpc MOCK_AI=1 TX_TYPE=auto WEB_DIR=
    if [ "${REAL_AI:-}" = 1 ]; then
        # The real services, with the keys from .env. Say what is missing instead of failing later.
        missing=""
        [ -n "${ANTHROPIC_API_KEY:-}" ] || missing="$missing ANTHROPIC_API_KEY"
        [ -n "${ELEVENLABS_API_KEY:-}" ] || missing="$missing ELEVENLABS_API_KEY"
        if [ -n "$missing" ]; then echo "REAL_AI=1 needs these in .env:$missing"; exit 0; fi
        export MOCK_AI=0
    fi
    export MOCK_USDT_ADDRESS={{anvil_usdt}} LEVEL_NFT_ADDRESS={{anvil_levels}} ARCADE_VAULT_ADDRESS={{anvil_vault}}
    export SCORE_SIGNER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 9)" RELAYER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 8)"
    # Account 7 mints for /host; the passcode is this run's own, never the one in .env.
    export CREATOR_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 7)" HOST_PASSCODE=e2e-host-passcode
    export DATA_DIR=./data/anvil PUBLIC_BASE_URL=http://localhost:5183 E2E_WEB_URL=http://localhost:5183
    setsid cargo run -q -p beatmint-server > target/tmp/shots-server.log 2>&1 &
    pids+=($!)
    setsid pnpm --filter web exec vite --port 5183 --strictPort > target/tmp/shots-web.log 2>&1 &
    pids+=($!)
    for attempt in $(seq 1 300); do curl -sf http://localhost:5183/api/config >/dev/null 2>&1 && break; sleep 1; done
    curl -sf http://localhost:5183/api/config >/dev/null || { tail -20 target/tmp/shots-server.log target/tmp/shots-web.log; exit 1; }
    cd web && {{command}}

# Screenshots of the home and play screens at 1920x1080 and 390x844 into docs/screenshots/,
# with frame timing of the play screen: just shots before, just shots after.
# Starts its own local chain, server (:8797) and web app (:5183), so it runs beside `just preview`.
shots label="after": (_with-stack "SHOT_LABEL=" + label + " node e2e/shots.mjs")

# Backup video of the main flow for the stage, 1920x1080, into fixtures/demo-video/ (not
# committed): prompt → song → mint → pay → countdown → a bot plays → result → score on
# chain → leaderboard, on a local chain; the song is mixed in afterwards. MOCK_AI by default;
# REAL_AI=1 just record-demo makes the song with the real services (about $0.12, or nothing
# if this prompt was made before) and the announcer speaks on the result screen.
record-demo: (_with-stack "node e2e/record-demo.mjs")

# If the PDF cannot be made (no Chromium for Playwright), open target/RUNBOOK_DEMO_DAY.html
# in a browser and print it (Ctrl+P, A4).
# The demo-day runbook as an A4 PDF to print and carry: target/RUNBOOK_DEMO_DAY.pdf
runbook:
    #!/usr/bin/env python3
    import html, os, re, shutil, subprocess, sys
    lines = open('docs/RUNBOOK_DEMO_DAY.md', encoding='utf-8').read().splitlines()

    def inline(text):
        parts = text.split('`')
        out = []
        for i, part in enumerate(parts):
            part = html.escape(part)
            if i % 2:
                out.append('<code>' + part + '</code>')
            else:
                out.append(re.sub(r'\*\*(.+?)\*\*', r'<b>\1</b>', part))
        return ''.join(out)

    body, para, i = [], [], 0
    def flush():
        if para:
            body.append('<p>' + ' '.join(inline(t) for t in para) + '</p>')
            para.clear()
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        indent = len(line) - len(line.lstrip())
        if stripped.startswith('```'):
            flush()
            code, i = [], i + 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code.append(lines[i][indent:])
                i += 1
            body.append('<pre style="margin-left:%.1fem">%s</pre>' % (indent * 0.6, html.escape('\n'.join(code))))
        elif stripped.startswith('|'):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-+:?', c) for c in cells):
                    rows.append(cells)
                i += 1
            i -= 1
            head = ''.join('<th>' + inline(c) + '</th>' for c in rows[0])
            rest = ''.join('<tr>' + ''.join('<td>' + inline(c) + '</td>' for c in row) + '</tr>' for row in rows[1:])
            body.append('<table><tr>' + head + '</tr>' + rest + '</table>')
        elif stripped.startswith('#'):
            flush()
            level = len(stripped) - len(stripped.lstrip('#'))
            body.append('<h%d>%s</h%d>' % (level, inline(stripped[level:].strip()), level))
        elif re.match(r'(- |\d+\. )', stripped):
            flush()
            mark, text = stripped.split(' ', 1)
            mark = '•' if mark == '-' else mark
            body.append('<div class="li" style="margin-left:%.1fem"><span>%s</span>%s</div>' % (indent * 0.6, mark, inline(text)))
        elif not stripped:
            flush()
        elif indent and body and body[-1].startswith('<div class="li"'):
            body[-1] = body[-1][:-len('</div>')] + ' ' + inline(stripped) + '</div>'
        else:
            para.append(stripped)
        i += 1
    flush()

    style = """
    body { font-family: 'Noto Sans Thai', 'TH Sarabun New', sans-serif; font-size: 10pt; line-height: 1.34; color: #000; }
    h1 { font-size: 15pt; margin: 0 0 3pt; }
    h2 { font-size: 12pt; margin: 9pt 0 3pt; padding-top: 3pt; border-top: 1.5pt solid #000; page-break-after: avoid; }
    p { margin: 2pt 0; }
    .li { margin: 1pt 0; padding-left: 1.3em; text-indent: -1.3em; }
    .li span { display: inline-block; width: 1.3em; text-indent: 0; font-weight: bold; }
    pre { font-family: 'DejaVu Sans Mono', monospace; font-size: 8.5pt; background: #eee; border: 0.7pt solid #999; padding: 3pt 5pt; margin: 2pt 0 3pt; white-space: pre-wrap; page-break-inside: avoid; }
    code { font-family: 'DejaVu Sans Mono', monospace; font-size: 8.8pt; background: #eee; padding: 0 2pt; }
    pre code { background: none; }
    table { border-collapse: collapse; width: 100%; margin: 3pt 0; font-size: 9.5pt; }
    th, td { border: 0.7pt solid #666; padding: 2pt 4pt; vertical-align: top; text-align: left; }
    th { background: #ddd; }
    tr { page-break-inside: avoid; }
    """
    page = '<!doctype html><html lang="th"><head><meta charset="utf-8"><style>' + style + '</style></head><body>' + '\n'.join(body) + '</body></html>'
    open('target/RUNBOOK_DEMO_DAY.html', 'w', encoding='utf-8').write(page)
    # Chromium (installed for the e2e) lays out Thai next to code and bold correctly;
    # wkhtmltopdf overlapped them.
    printer = """
    const { chromium } = require('playwright')
    ;(async () => {
      const browser = await chromium.launch()
      const page = await browser.newPage()
      await page.goto('file://' + process.argv[1])
      await page.evaluate(() => document.fonts.ready)
      await page.pdf({ path: process.argv[2], format: 'A4', printBackground: true, margin: { top: '11mm', bottom: '13mm', left: '12mm', right: '12mm' },
        displayHeaderFooter: true, headerTemplate: '<span></span>',
        footerTemplate: '<div style="width:100%;text-align:center;font-size:8px"><span class="pageNumber"></span>/<span class="totalPages"></span></div>' })
      await browser.close()
    })()
    """
    made = subprocess.run(['node', '-e', printer, os.path.abspath('target/RUNBOOK_DEMO_DAY.html'), os.path.abspath('target/RUNBOOK_DEMO_DAY.pdf')], cwd='web')
    if made.returncode != 0:
        print('could not make the PDF: open target/RUNBOOK_DEMO_DAY.html in a browser and print it (Ctrl+P, A4)')
        print('  explorer.exe "$(wslpath -w target/RUNBOOK_DEMO_DAY.html)"')
        sys.exit(1)
    pages = ''
    if shutil.which('pdfinfo'):
        info = subprocess.run(['pdfinfo', 'target/RUNBOOK_DEMO_DAY.pdf'], capture_output=True, text=True).stdout
        pages = ' · ' + next((l.split()[-1] for l in info.splitlines() if l.startswith('Pages:')), '?') + ' pages A4'
    print('target/RUNBOOK_DEMO_DAY.pdf' + pages)

# The Boss Rush backup video for the stage, into target/demo-video/ (not committed): the
# projector screen and a phone recorded on a local chain (Boss Rush, 3 forms), then cut, with
# Thai captions and the game's own sounds put back, into beatmint-demo.mp4 (2-3 min) and
# beatmint-teaser.mp4 (30 s), with a still every 10 s in frames/. MOCK_AI by default;
# REAL_AI=1 just record-rush-demo makes the level with the real services (one Claude request,
# one song and twelve voice lines; a retake reuses them from target/demo-video/cache/).
record-rush-demo:
    BOSS_MODE=1 BOSS_TIERS=3 RAID_PARTY_SIZE=4 just _with-stack "node e2e/record-rush-demo.mjs"
    cd web && node e2e/demo-edit.mjs

# 15 s of the second round of effects (full, then the light set after the "ลูกเล่น" button) with
# the game's own sound, on a local chain with MOCK_AI: target/demo-video/juice2.mp4 (not
# committed) and stills at desktop and phone size in docs/qa/juice2/.
record-juice2:
    BOSS_MODE=1 BOSS_TIERS=3 RAID_PARTY_SIZE=4 just _with-stack "node e2e/record-juice2.mjs"

# Cuts the last raw recording of record-rush-demo again (captions, timing), calling nothing.
demo-edit:
    cd web && node e2e/demo-edit.mjs

# 50 guests join, pay, play and submit at the same moment on a fresh local chain.
# LOAD_PLAYERS=100 just load for more; ANVIL_BLOCK_TIME=5 just load for a chain with real block times.
load: (e2e "flow.mjs" "load.mjs")

# The same load test as a raid: BOSS_MODE on, 50 guests fighting one shared boss.
load-boss:
    BOSS_MODE=1 just load

# Party mode on the local chain: like dev-local, but reachable from phones on the same Wi-Fi.
# Open the printed address plus /#/host on this machine, and scan the QR code with a phone.
party:
    #!/usr/bin/env bash
    set -euo pipefail
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    echo "host screen: http://${ip:-<this machine's IP>}:5173/#/host   (same Wi-Fi; under WSL2 see docs/DEMO_CHECKLIST.md)"
    BEATMINT_LAN=1 PUBLIC_BASE_URL="http://${ip:-localhost}:5173" just dev-local

# Demo-day mode: production web build (offline cache, /api proxied) on :4173 plus the server.
# Listens on the network so phones on the same Wi-Fi can join from the host screen's QR code.
# Reads contract addresses and keys from .env.
preview: build-wasm
    pnpm --filter web build
    trap 'kill 0' EXIT; cargo run --release -p beatmint-server & pnpm --filter web exec vite preview --port 4173 --strictPort --host & wait

# Everything needed to run BeatMint anywhere: the server binary and the built web app.
# Run it with WEB_DIR pointing at the web build and the server serves the site and the API.
build-release: build-wasm
    pnpm --filter web build
    cargo build --release -p beatmint-server
    @echo "built: target/release/beatmint-server and web/dist"
    @echo "run:   WEB_DIR=web/dist PUBLIC_BASE_URL=https://your.address target/release/beatmint-server"

# Sends the release build to a Linux server and restarts it there (docs/DEPLOY_TENCENT.md).
# Needs DEPLOY_HOST=user@host and DEPLOY_DOMAIN=your.domain (in .env or on the command line).
# DEPLOY_DRY_RUN=1 just deploy-server prints every step and changes nothing. This is the web
# server only: it does not deploy contracts and never sends .env.
deploy-server: build-release
    deploy/deploy.sh

# The product on a public HTTPS address through a Cloudflare quick tunnel (no account needed),
# so any phone can join whatever network it is on. Prints the address and a QR code.
# `just tunnel` uses the contracts and keys in .env; `just tunnel local` starts a fresh anvil
# chain with test money instead (guests only: the chain's test wallets are not reachable).
# The address changes every run and stops working when this command stops.
tunnel mode="env": build-release
    #!/usr/bin/env bash
    set -uo pipefail
    command -v cloudflared >/dev/null || { echo "cloudflared is not installed: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"; exit 1; }
    case "{{mode}}" in env|local) ;; *) echo "usage: just tunnel [local]"; exit 1 ;; esac
    ports="8787"; [ "{{mode}}" = local ] && ports="8545 8787"
    for port in $ports; do
        if (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; then
            echo "port $port is in use; stop whatever is running there first"; exit 1
        fi
    done
    mkdir -p target/tmp
    pids=()
    cleanup() { for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null; done; kill $(jobs -p) 2>/dev/null; }
    trap cleanup EXIT
    trap 'exit 0' INT TERM

    # The tunnel comes first: the server needs to know its public address when it starts.
    : > target/tmp/cloudflared.log
    # HTTP/2 (TCP) by default: on this machine's network QUIC (UDP) moved a 1.4 MB song in 60-100 s,
    # HTTP/2 in 4-40 s. TUNNEL_PROTOCOL=quic or auto switches back.
    setsid cloudflared tunnel --no-autoupdate --protocol "${TUNNEL_PROTOCOL:-http2}" --url http://localhost:8787 > target/tmp/cloudflared.log 2>&1 &
    pids+=($!)
    url=""
    for attempt in $(seq 1 60); do
        url="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' target/tmp/cloudflared.log | head -1)"
        [ -n "$url" ] && break
        sleep 0.5
    done
    [ -n "$url" ] || { echo "cloudflared gave no address:"; tail -20 target/tmp/cloudflared.log; exit 1; }

    if [ "{{mode}}" = local ]; then
        setsid just chain > target/tmp/tunnel-chain.log 2>&1 &
        pids+=($!)
        for attempt in $(seq 1 120); do
            grep -q "anvil is running" target/tmp/tunnel-chain.log 2>/dev/null && break
            sleep 0.5
        done
        grep -q "anvil is running" target/tmp/tunnel-chain.log || { cat target/tmp/tunnel-chain.log; exit 1; }
        export RPC_URL={{anvil_rpc}} CHAIN_ID=31337 EXPLORER_URL= PUBLIC_RPC_URL=/rpc DATA_DIR=./data/anvil
        export MOCK_USDT_ADDRESS={{anvil_usdt}} LEVEL_NFT_ADDRESS={{anvil_levels}} ARCADE_VAULT_ADDRESS={{anvil_vault}}
        export SCORE_SIGNER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 9)"
        export RELAYER_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 8)"
        export CREATOR_PRIVATE_KEY="$(cast wallet private-key "{{anvil_mnemonic}}" 7)"
        export TX_TYPE="${TX_TYPE:-auto}" MOCK_AI="${MOCK_AI:-1}"
    fi
    export PORT=8787 WEB_DIR=web/dist PUBLIC_BASE_URL="$url"
    setsid target/release/beatmint-server > target/tmp/tunnel-server.log 2>&1 &
    pids+=($!)

    # A new quick-tunnel name takes a few seconds to resolve everywhere.
    ready=""
    for attempt in $(seq 1 60); do
        curl -sf --max-time 5 "$url/api/health" >/dev/null 2>&1 && { ready=1; break; }
        sleep 1
    done
    cat target/tmp/tunnel-server.log
    echo
    (cd web && node scripts/qr-terminal.mjs "$url/#/host")
    echo
    echo "host screen (projector): $url/#/host"
    echo "phones:                  scan the code on the host screen, or open $url"
    [ -n "$ready" ] || echo "warning: $url did not answer yet; give it a few more seconds (log: target/tmp/cloudflared.log)"
    echo "Ctrl+C stops the tunnel and the server."
    # In the background with `wait`, so a stop signal is acted on at once.
    tail -n 0 -f target/tmp/tunnel-server.log &
    wait $!

# One-time setup of the named Cloudflare tunnel that puts this computer at https://beatmint.party
# (the domain must be on the same Cloudflare account). Before it, once, in a browser:
#   cloudflared tunnel login
# Then this creates the tunnel "beatmint" (unless it exists), points the hostname at it and
# writes ~/.cloudflared/beatmint.yml. Everything it makes stays in ~/.cloudflared, outside this
# repository: the credentials file there lets anyone run the tunnel, so it is never copied here.
#   just tunnel-setup                       just tunnel-setup play.beatmint.party
tunnel-setup hostname="beatmint.party":
    #!/usr/bin/env bash
    set -euo pipefail
    command -v cloudflared >/dev/null || { echo "cloudflared is not installed: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"; exit 1; }
    dir="${CLOUDFLARED_DIR:-$HOME/.cloudflared}"
    [ -f "$dir/cert.pem" ] || { echo "not logged in yet: run  cloudflared tunnel login  and choose the zone of {{hostname}} in the browser, then run this again"; exit 1; }
    tunnel_id() { cloudflared tunnel list --name beatmint --output json | jq -r '.[0].id // empty'; }
    id="$(tunnel_id)"
    if [ -z "$id" ]; then
        cloudflared tunnel create beatmint
        id="$(tunnel_id)"
    fi
    [ -n "$id" ] || { echo "the tunnel was not created"; exit 1; }
    [ -f "$dir/$id.json" ] || { echo "the tunnel beatmint ($id) exists, but its credentials file $dir/$id.json is not on this computer."; echo "copy it from the computer that created the tunnel, or delete the tunnel (cloudflared tunnel delete beatmint) and run this again"; exit 1; }
    # Fails, changing nothing, if the hostname already has a record: look at it in the
    # dashboard before deciding to replace it (cloudflared tunnel route dns --overwrite-dns).
    cloudflared tunnel route dns beatmint "{{hostname}}"
    umask 077
    printf '%s\n' "tunnel: $id" "credentials-file: $dir/$id.json" "ingress:" "  - hostname: {{hostname}}" "    service: http://localhost:8787" "  - service: http_status:404" > "$dir/beatmint.yml"
    echo "tunnel beatmint ($id) → https://{{hostname}} → http://localhost:8787"
    echo "config: $dir/beatmint.yml    next: just tunnel-named"

# The product at its lasting address, https://beatmint.party, through the named tunnel set up
# by `just tunnel-setup`: builds, starts the server with the contracts and keys in .env and
# PUBLIC_BASE_URL set to that address (so minting is allowed: the address outlives this run),
# then the tunnel. Ctrl+C stops both; the address answers again the next time this runs.
tunnel-named: build-release
    #!/usr/bin/env bash
    set -uo pipefail
    command -v cloudflared >/dev/null || { echo "cloudflared is not installed: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"; exit 1; }
    config="${CLOUDFLARED_DIR:-$HOME/.cloudflared}/beatmint.yml"
    [ -f "$config" ] || { echo "$config is missing: run  just tunnel-setup  first"; exit 1; }
    hostname="$(sed -n 's/^ *- hostname: *//p' "$config" | head -1)"
    [ -n "$hostname" ] || { echo "$config names no hostname: run  just tunnel-setup  again"; exit 1; }
    url="https://$hostname"
    if (exec 3<>/dev/tcp/127.0.0.1/8787) 2>/dev/null; then echo "port 8787 is in use; stop whatever is running there first (just preview?)"; exit 1; fi
    mkdir -p target/tmp
    pids=()
    cleanup() { for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null; done; kill $(jobs -p) 2>/dev/null; }
    trap cleanup EXIT
    trap 'exit 0' INT TERM

    export PORT=8787 WEB_DIR=web/dist PUBLIC_BASE_URL="$url"
    setsid target/release/beatmint-server > target/tmp/tunnel-server.log 2>&1 &
    pids+=($!)
    for attempt in $(seq 1 40); do
        curl -sf --max-time 2 http://localhost:8787/api/health >/dev/null 2>&1 && break
        sleep 0.5
    done
    curl -sf --max-time 2 http://localhost:8787/api/health >/dev/null 2>&1 || { echo "the server did not start:"; cat target/tmp/tunnel-server.log; exit 1; }
    # HTTP/2 (TCP) by default, as in `just tunnel`: QUIC (UDP) was much slower on this
    # machine's network. TUNNEL_PROTOCOL=quic or auto switches back.
    setsid cloudflared tunnel --config "$config" --no-autoupdate --protocol "${TUNNEL_PROTOCOL:-http2}" run beatmint > target/tmp/cloudflared.log 2>&1 &
    pids+=($!)
    ready=""
    for attempt in $(seq 1 60); do
        curl -sf --max-time 5 "$url/api/health" >/dev/null 2>&1 && { ready=1; break; }
        sleep 1
    done
    cat target/tmp/tunnel-server.log
    echo
    (cd web && node scripts/qr-terminal.mjs "$url/#/host")
    echo
    echo "host screen (projector): $url/#/host"
    echo "phones:                  scan the code on the host screen, or open $url"
    if [ -n "$ready" ]; then
        blocked="$(curl -sf --max-time 5 "$url/api/config" | jq -r '.mintBlocked // "no"')"
        echo "minting blocked:         $blocked"
    else
        echo "warning: $url did not answer yet (log: target/tmp/cloudflared.log)"; tail -5 target/tmp/cloudflared.log
    fi
    echo "check it from outside:   just tunnel-timing $url"
    echo "Ctrl+C stops the tunnel and the server."
    tail -n 0 -f target/tmp/tunnel-server.log &
    wait $!

# Looks at a running public address the way a phone does: the API, the page, the service
# worker, the WASM, and a level's song when there is one, each fetched twice with the time,
# the size and whether Cloudflare answered from its cache (HIT) or asked this computer (MISS);
# then a headless browser checks the service worker, the level list, a leaderboard and a song.
#   just tunnel-timing                      just tunnel-timing https://play.beatmint.party
tunnel-timing url="https://beatmint.party":
    #!/usr/bin/env bash
    set -uo pipefail
    url="{{url}}"; url="${url%/}"
    look() {
        local label="$1" address="$2"
        for round in 1 2; do
            curl -s -o /dev/null --max-time 120 -H 'accept-encoding: gzip, br' \
                -w "  %{http_code}  %{time_total}s  %{size_download} B  cache=%header{cf-cache-status}  [%header{cache-control}]  $label\n" "$address" \
                || echo "  FAILED  $label  $address"
        done
    }
    echo "$url"
    look "/api/health" "$url/api/health"
    look "/api/config" "$url/api/config"
    look "/ (page)" "$url/"
    look "/sw.js (service worker)" "$url/sw.js"
    page="$(curl -s --max-time 30 "$url/")"
    script="$(printf '%s' "$page" | grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' | head -1)"
    [ -n "$script" ] && look "$script" "$url$script"
    worker="$(curl -s --max-time 30 "$url/sw.js")"
    wasm="$(printf '%s' "$worker" | grep -oE '/assets/[A-Za-z0-9_-]+\.wasm' | head -1)"
    [ -n "$wasm" ] && look "$wasm" "$url$wasm"
    printf '%s' "$worker" | grep -q "VERSION = '[0-9a-f]\{12\}'" && echo "  service worker: built with a version and a file list" || echo "  service worker: NOT the built one"
    # A level this server holds, if any: its song is what fifty phones fetch at once.
    hash="$(ls "${DATA_DIR:-data}/levels" 2>/dev/null | grep -E '^0x[0-9a-f]{64}$' | head -1)"
    if [ -n "$hash" ]; then
        look "level song, smaller copy" "$url/api/levels/$hash/audio.webm"
        look "level song, original" "$url/api/levels/$hash/audio.bin"
        look "level beatmap" "$url/api/levels/$hash/beatmap.json"
    else
        echo "  no level in ${DATA_DIR:-data}/levels yet: make one, then run this again to time its song"
    fi
    echo "  leaderboard: read from the chain by the browser through $(curl -s --max-time 10 "$url/api/config" | jq -r '.chain.rpcUrl // "no chain"')"
    # The same address in a real browser (nothing is paid or changed).
    (cd web && PUBLIC_URL="$url" node e2e/public-check.mjs)

# With a server running (for example `just preview`): one new guest gets test USDT and an approval,
# gas paid by the relayer. Works on any chain and needs no level; on testnet it costs the
# relayer about 0.0054 tKUB. E2E_SERVER_URL points it at another server.
relayer-smoke:
    cd web && node e2e/relayer-smoke.mjs

# Which AI keys are set in .env: GEMINI_API_KEY, ANTHROPIC_API_KEY, ELEVENLABS_API_KEY and
# ELEVENLABS_VOICE_ID, each as "set" or "not set" only; then the language models in the
# order they will really be asked (LLM_ORDER, only those with a key) with the model of each
# (GEMINI_MODEL, CLAUDE_MODEL), Gemini's reasoning_effort and the ElevenLabs limit. Calls nothing.
ai-check:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- check

# The real AI services, one at a time and timed, each step reported on its own:
#   1 Gemini rewrites the prompt
#   2 Claude rewrites three prompts with claude-opus-5-5 and claude-haiku-5-5, side by side
#   3 ElevenLabs Music composes 45 s          4 the engine charts it (BPM, notes)
#   5 a language model writes an announcer's line and ElevenLabs reads it
# If no language model answers or they are skipped, the built-in rewrite of the prompt and a
# built-in line go to ElevenLabs instead, as on the server. Results go to fixtures/ai-smoke/
# (not committed). About $0.15 a run. A missing key skips its step.
#   just ai-smoke        just ai-smoke "หมอลำ EDM งานวัด"        just ai-smoke --skip-claude
#   just ai-smoke --skip-gemini
[positional-arguments]
ai-smoke *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- smoke "$@"

# One whole boss level with the real services, the way the server makes one, each step timed:
#   1 a language model (Gemini, then Claude) writes the song's brief and the boss, in one request
#   2 ElevenLabs Music composes 45 s     3 the engine charts it with a rage phase
#   4 ElevenLabs voices the boss's four lines (no more than ELEVENLABS_MAX_CONCURRENCY at a time)
# Never touches a chain: no RPC, no wallet, nothing minted. Costs ElevenLabs credits (one
# song and four short lines, a little more than `just ai-smoke`). Results go to
# fixtures/boss-smoke/ (not committed).
#   just boss-smoke        just boss-smoke "lo-fi ฝนตก ชิลๆ"
[positional-arguments]
boss-smoke *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- boss "$@"

# The ElevenLabs account's usage counter (character_count) and limit this billing period, from
# GET /v1/user/subscription. Read it before and after a job to see what the job cost. No key is printed.
eleven-credits:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- credits

# Times Gemini alone (free; no ElevenLabs, no Claude, no chain) on the request a boss level
# makes, once per round for each reasoning_effort. "default" sends none. 20 requests at most.
#   just gemini-timing        just gemini-timing --efforts default,low,medium --rounds 3
[positional-arguments]
gemini-timing *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- gemini-timing "$@"

# Every line and voice of the announcer (6 kinds of moment x 3), made ahead of time into
# DATA_DIR so nothing is written or voiced on stage: about $0.20 once. Run it with the same
# DATA_DIR the server will use. `--force` throws the old ones away first.
warm-commentary *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- commentary {{args}}

# The game's sound effects (web/public/sfx/ + manifest.json): hit-perfect, hit-great,
# hit-good, miss, boss-hurt, boss-rage, boss-defeated and combo, made by ElevenLabs Sound
# Effects (eleven_text_to_sound_v3) through the same gate as the server (no more than
# ELEVENLABS_MAX_CONCURRENCY at a time). 0.5 s each, 2 s for boss-rage and boss-defeated:
# about 280 credits for all eight. ffmpeg cuts the silence before each sound. ElevenLabs'
# answers are kept in fixtures/sfx-raw/ (not committed): sounds already there are not made
# again; `--force` remakes them; `--reprocess` calls no service and only trims again.
# Without these files the game plays sounds it makes itself.
make-sfx *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- sfx {{args}}

# The four backup levels for the stage (web/public/fallback/ + manifest.json), made by the
# real services: about $0.50 for all four. Songs already there are kept; `--force` remakes them.
# `--rechart` composes nothing and calls no service: it charts the songs already on disk again
# and rewrites their titles, tempo and note counts in the manifest.
make-fallbacks *args:
    cargo run --release -q -p beatmint-server --bin beatmint-ai -- fallbacks {{args}}

# One whole round on KUB testnet with the contracts and keys in .env: mint a level (mock AI),
# a guest pays, plays and submits through the relayer, the round closes after its minimum
# time, the prize is claimed and the creator withdraws. Prints gas, cost and time per step.
# Spends real tKUB (about 0.02 from the deployer, 0.02 from the relayer) and leaves one test
# level on the chain. TESTNET_PLAYERS=3 just testnet-e2e sends more guests. Needs port 8787.
testnet-e2e: build-wasm
    #!/usr/bin/env bash
    set -uo pipefail
    for name in MOCK_USDT_ADDRESS LEVEL_NFT_ADDRESS ARCADE_VAULT_ADDRESS DEPLOYER_PRIVATE_KEY SCORE_SIGNER_PRIVATE_KEY RELAYER_PRIVATE_KEY; do
        [ -n "${!name:-}" ] || { echo "$name is not set in .env"; exit 1; }
    done
    if (exec 3<>/dev/tcp/127.0.0.1/8787) 2>/dev/null; then echo "port 8787 is in use; stop whatever is running there first"; exit 1; fi
    cargo build --release -q -p beatmint-server || exit 1
    logs="target/tmp/testnet-e2e/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$logs"
    # The token URI of this test level points at this computer; that is accepted on purpose.
    PORT=8787 PUBLIC_BASE_URL=http://localhost:8787 WEB_DIR= PUBLIC_RPC_URL= ALLOW_TEMPORARY_TOKEN_URI=1 \
        MOCK_AI=1 MOCK_AI_DELAY_MS=0 MOCK_AI_COMPOSE_DELAY_MS=0 DATA_DIR="${DATA_DIR:-./data}" \
        target/release/beatmint-server > "$logs/server.log" 2>&1 &
    server=$!
    trap 'kill $server 2>/dev/null' EXIT
    for _ in $(seq 1 30); do curl -sf -m 2 http://localhost:8787/api/health >/dev/null && break; sleep 1; done
    (cd web && E2E_SERVER_URL=http://localhost:8787 node e2e/testnet.mjs) 2>&1 | tee "$logs/run.log"
    status=${PIPESTATUS[0]}
    echo "log: $logs/run.log (server: $logs/server.log)"
    exit $status

# With `just tunnel local` running in another terminal: checks the public address in a headless
# browser (HTTPS, offline cache, guest wallet, song progress, relayed play), then sends
# 10 guests through it. First run: `pnpm --filter web exec playwright install chromium`.
tunnel-check:
    #!/usr/bin/env bash
    set -euo pipefail
    url="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' target/tmp/cloudflared.log 2>/dev/null | head -1 || true)"
    [ -n "$url" ] || { echo "no tunnel found: start 'just tunnel local' first"; exit 1; }
    cd web
    # On a slow link Node gives each address 250 ms to connect by default, and then fails.
    export NODE_OPTIONS="--network-family-autoselection-attempt-timeout=3000"
    TUNNEL_URL="$url" node e2e/tunnel.mjs
    E2E_SERVER_URL="$url" E2E_WEB_URL="$url" E2E_LEVEL=1 LOAD_PLAYERS="${LOAD_PLAYERS:-10}" node e2e/load.mjs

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

# A new, empty set of all three contracts, so the demo starts from level #1.
# `just redeploy-fresh` only simulates and prints the gas; `just redeploy-fresh confirm` deploys,
# verifies, writes the three new addresses into .env and lists the set in docs/DEPLOYMENTS.md
# (earlier sets stay listed there; contracts/broadcast keeps every run). Costs about 0.16 tKUB.
redeploy-fresh mode="dry":
    deploy/redeploy-fresh.sh {{mode}}

# Sends tKUB from the deployer wallet to another address on KUB testnet, for example your
# MetaMask wallet: just fund 0xYourAddress 0.2
fund to amount="0.2":
    cd web && node scripts/fund.mjs {{to}} {{amount}}

# Simulate the deployment without sending transactions
deploy-dry:
    cd contracts && forge script script/Deploy.s.sol --rpc-url {{rpc}} --legacy

# KUB Mainnet (chain 96, real KUB): shows the deployer, the gas price and a simulation, then
# asks you to type MAINNET before anything is sent. Writes deployments/mainnet.json (never
# .env, never an existing file); the server uses it with KUB_NETWORK=mainnet.
# MAINNET_USDT_ADDRESS=0x… uses a token that is already on mainnet instead of a new MockUSDT.
deploy-mainnet:
    deploy/deploy-mainnet.sh send

# KUB Mainnet, once after deploying: the relayer lets the vault take the play fees it pays for
# guests from its USDT. Shows the relayer's USDT and the allowance, then asks for MAINNET.
mainnet-approve:
    @cd web && node scripts/mainnet-approve.mjs

# KUB Mainnet: the relayer swaps KUB for USDT on KUBLERX to pay the guests' play fees with.
# Shows a real quote and the balances, then asks for MAINNET. MAINNET_SWAP_KUB=0.3 by default;
# the swap is undone if it would give more than 3% less than the quote.
mainnet-swap:
    @cd web && node scripts/mainnet-swap.mjs

# The same without sending anything: the simulation and its gas estimate only.
deploy-mainnet-dry:
    deploy/deploy-mainnet.sh dry
