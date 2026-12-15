#!/usr/bin/env bash
# The BeatMint contracts on KUB Mainnet (chain 96). Real KUB pays the gas.
# Run through `just deploy-mainnet-dry` (simulation, nothing is sent) or `just deploy-mainnet`
# (asks you to type MAINNET, then sends).
#
# The new addresses are written to deployments/mainnet.json, which the server reads when
# KUB_NETWORK=mainnet. .env and the testnet addresses in it are never read for addresses and
# never changed. An existing deployments/mainnet.json is never overwritten.
#
# Settings (all optional):
#   MAINNET_USDT_ADDRESS     a token that already exists on mainnet, used as the game's USDT.
#                            Empty: a new MockUSDT is deployed with the other two contracts.
#   MAINNET_PLAY_FEE         price of one play in the token's base units (default 1000 =
#                            0.001 of a 6-decimal token).
# The relayer (RELAYER_PRIVATE_KEY) is set in the vault as the one address that may pay play
# fees for guests (playFor). After deploying, it approves the vault once: just mainnet-approve
#   KUB_MAINNET_RPC_URL      default https://rpc.bitkubchain.io
#   KUBSCAN_MAINNET_API_URL  default https://www.kubscan.com/api (docs.kubchain.com)
#   MAINNET_VERIFY=0         do not verify on KubScan
# Keys are read from the environment by forge; this script never prints them.
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-dry}"
case "$mode" in dry|send) ;; *) echo "usage: deploy/deploy-mainnet.sh dry|send"; exit 1 ;; esac
rpc="${KUB_MAINNET_RPC_URL:-https://rpc.bitkubchain.io}"
out="${MAINNET_DEPLOYMENTS_FILE:-deployments/mainnet.json}"
verifier_url="${KUBSCAN_MAINNET_API_URL:-https://www.kubscan.com/api}"
broadcast="${FOUNDRY_BROADCAST:-broadcast}"
token="${MAINNET_USDT_ADDRESS:-}"
fee="${MAINNET_PLAY_FEE:-1000}"

for name in DEPLOYER_PRIVATE_KEY SCORE_SIGNER_PRIVATE_KEY RELAYER_PRIVATE_KEY; do
    [ -n "${!name:-}" ] || { echo "$name is not set in .env"; exit 1; }
done
chain="$(cast chain-id --rpc-url "$rpc")"
[ "$chain" = 96 ] || { echo "$rpc answers with chain $chain, not KUB Mainnet (96): nothing was sent"; exit 1; }
[ ! -e "$out" ] || { echo "$out already exists: a mainnet set is deployed. Move the file away first if a new set is really wanted."; exit 1; }
[[ "$fee" =~ ^[1-9][0-9]*$ ]] || { echo "MAINNET_PLAY_FEE must be a whole number above 0"; exit 1; }

# The deployer's address is worked out from the key inside node; the key is not passed on a command line.
deployer="$(cd web && node --input-type=module -e "import { addressOf } from './scripts/balances.mjs'; console.log(addressOf(process.env.DEPLOYER_PRIVATE_KEY).address ?? '')")"
[ -n "$deployer" ] || { echo "DEPLOYER_PRIVATE_KEY is not a valid private key"; exit 1; }
relayer="$(cd web && node --input-type=module -e "import { addressOf } from './scripts/balances.mjs'; console.log(addressOf(process.env.RELAYER_PRIVATE_KEY).address ?? '')")"
[ -n "$relayer" ] || { echo "RELAYER_PRIVATE_KEY is not a valid private key"; exit 1; }
balance="$(cast balance "$deployer" --rpc-url "$rpc")"
price="$(cast gas-price --rpc-url "$rpc")"

echo "KUB Mainnet (chain 96) via $rpc"
echo "deployer   $deployer · $(cast from-wei "$balance") KUB · gas price $(cast from-wei "$price" gwei) gwei"
if [ -n "$token" ]; then
    [ "$(cast code "$token" --rpc-url "$rpc")" != 0x ] || { echo "MAINNET_USDT_ADDRESS $token has no contract on mainnet"; exit 1; }
    decimals="$(cast call "$token" 'decimals()(uint8)' --rpc-url "$rpc")"
    echo "token      $token · $(cast call "$token" 'name()(string)' --rpc-url "$rpc") · $(cast call "$token" 'symbol()(string)' --rpc-url "$rpc") · $decimals decimals (already on chain, not deployed)"
    echo "contracts  LevelNFT, ArcadeVault"
else
    decimals=6
    echo "token      a new MockUSDT is deployed (free test token with a faucet, not real USDT)"
    echo "contracts  MockUSDT, LevelNFT, ArcadeVault"
fi
echo "relayer    $relayer · pays the play fee for guests (set in the vault with setRelayer)"
echo "play fee   $fee base units = $(python3 -c "print(f'{$fee / 10**$decimals:.6f}'.rstrip('0').rstrip('.'))") token a play (fixed once deployed)"
echo

# Only the mainnet settings reach the deploy script: the testnet addresses from .env are removed.
settings=(env -u MOCK_USDT_ADDRESS -u LEVEL_NFT_ADDRESS -u ARCADE_VAULT_ADDRESS PLAY_FEE="$fee" VAULT_RELAYER="$relayer")
[ -z "$token" ] || settings+=(MOCK_USDT_ADDRESS="$token")

echo "simulation (nothing is sent):"
(cd contracts && "${settings[@]}" forge script script/Deploy.s.sol --rpc-url "$rpc" --legacy) \
    | grep -E "Estimated|ADDRESS=|score signer|vault relayer" | sed 's/^/  /' || true
if [ "$mode" = dry ]; then
    echo
    echo "Nothing was sent. To deploy for real: just deploy-mainnet"
    exit 0
fi

echo
echo "This sends real transactions on KUB Mainnet and spends real KUB from $deployer."
read -r -p "Type MAINNET to send, anything else to stop: " answer
[ "$answer" = MAINNET ] || { echo "stopped: nothing was sent"; exit 1; }

verify=()
[ "${MAINNET_VERIFY:-1}" = 0 ] || verify=(--verify --verifier blockscout --verifier-url "$verifier_url")
record="contracts/$broadcast/Deploy.s.sol/96/run-latest.json"
before="$(stat -c %Y "$record" 2>/dev/null || echo 0)"
status=0
(cd contracts && "${settings[@]}" forge script script/Deploy.s.sol --rpc-url "$rpc" --broadcast --legacy --slow "${verify[@]}") \
    | grep -vE "^Warning|^ *-->|^ *\||^ *[0-9]+ \||^$" || status=$?
after="$(stat -c %Y "$record" 2>/dev/null || echo 0)"
[ "$after" -gt "$before" ] || { echo "no new deployment was recorded; $out was not written"; exit 1; }
[ "$status" = 0 ] || echo "forge ended with an error after sending (often verification); continuing with what is on chain"

mkdir -p "$(dirname "$out")"
python3 - "$record" "$out" "$token" "$fee" "$deployer" "$relayer" <<'PY'
import datetime, json, os, subprocess, sys
record, out, token, fee, deployer, relayer = sys.argv[1:]
run = json.load(open(record))
checksum = lambda address: subprocess.check_output(["cast", "to-check-sum-address", address], text=True).strip()
found = {}
for tx, receipt in zip(run["transactions"], run["receipts"]):
    if receipt["status"] not in ("0x1", 1, "1"):
        sys.exit(f"transaction {tx['hash']} ({tx.get('contractName')} {tx.get('function') or 'create'}) failed; {out} was not written")
    if tx.get("transactionType") != "CREATE":
        continue
    found[tx["contractName"]] = {"address": checksum(tx["contractAddress"]), "tx": tx["hash"], "gasUsed": int(receipt["gasUsed"], 16)}
expected = ["ArcadeVault", "LevelNFT"] + ([] if token else ["MockUSDT"])
if sorted(found) != expected:
    sys.exit(f"expected new contracts {expected}, the record has {sorted(found)}; {out} was not written")
deployment = {
    "network": "mainnet",
    "chainId": 96,
    "usdt": checksum(token) if token else found["MockUSDT"]["address"],
    "usdtKind": "existing token" if token else "MockUSDT deployed with this set",
    "levelNft": found["LevelNFT"]["address"],
    "arcadeVault": found["ArcadeVault"]["address"],
    "playFee": fee,
    "relayer": relayer,
    "deployer": deployer,
    "deployedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "transactions": found,
}
# "x": the file is created, never replaced.
with open(out, "x") as file:
    json.dump(deployment, file, indent=2)
    file.write("\n")
print(f"\nwritten to {out}:")
for name in ("usdt", "levelNft", "arcadeVault"):
    print(f"  {name:12s} https://www.kubscan.com/address/{deployment[name]}")
PY
echo
echo "Next: 1. just mainnet-swap (USDT for the relayer $relayer)  2. just mainnet-approve  3. start the server with"
echo "KUB_NETWORK=mainnet (it reads $out). The testnet set in .env is untouched."
