#!/usr/bin/env bash
# A new, empty set of the three contracts, so levels and plays start again from #1.
# Run through `just redeploy-fresh` (simulation) or `just redeploy-fresh confirm` (real).
# On confirm: deploys, verifies where the chain has an explorer, writes the three new
# addresses into .env (only those three lines) and adds the new set to docs/DEPLOYMENTS.md,
# where the earlier sets stay listed. Old files in contracts/broadcast are kept.
# Keys are read from the environment by forge; this script never reads or prints them.
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-dry}"
case "$mode" in dry|confirm) ;; *) echo "usage: just redeploy-fresh [confirm]"; exit 1 ;; esac
rpc="${DEPLOY_RPC_URL:-${KUB_TESTNET_RPC_URL:-https://rpc-testnet.bitkubchain.io}}"
env_file="${REDEPLOY_ENV_FILE:-.env}"
doc="${REDEPLOY_DOC:-docs/DEPLOYMENTS.md}"
for name in DEPLOYER_PRIVATE_KEY SCORE_SIGNER_PRIVATE_KEY; do
    [ -n "${!name:-}" ] || { echo "$name is not set in .env"; exit 1; }
done
[ -f "$env_file" ] || { echo "$env_file does not exist"; exit 1; }
for name in MOCK_USDT_ADDRESS LEVEL_NFT_ADDRESS ARCADE_VAULT_ADDRESS; do
    grep -q "^$name=" "$env_file" || { echo "$env_file has no $name= line to update"; exit 1; }
done
chain="$(cast chain-id --rpc-url "$rpc")"
echo "chain $chain via $rpc"
echo "in use now: USDT ${MOCK_USDT_ADDRESS:-none} · levels ${LEVEL_NFT_ADDRESS:-none} · vault ${ARCADE_VAULT_ADDRESS:-none}"

# With the three addresses unset the deploy script creates all three again.
fresh=(env -u MOCK_USDT_ADDRESS -u LEVEL_NFT_ADDRESS -u ARCADE_VAULT_ADDRESS)
if [ "$mode" = dry ]; then
    (cd contracts && "${fresh[@]}" forge script script/Deploy.s.sol --rpc-url "$rpc" --legacy) \
        | grep -E "Estimated|ADDRESS=|score signer|SIMULATION" || true
    echo
    echo "Nothing was sent. To deploy for real: just redeploy-fresh confirm"
    exit 0
fi

verify=()
case "$chain" in
    25925|96) verify=(--verify --verifier blockscout --verifier-url "${KUBSCAN_API_URL:-https://testnet.kubscan.com/api}") ;;
esac
record="contracts/broadcast/Deploy.s.sol/$chain/run-latest.json"
before="$(stat -c %Y "$record" 2>/dev/null || echo 0)"
status=0
(cd contracts && "${fresh[@]}" forge script script/Deploy.s.sol --rpc-url "$rpc" --broadcast --legacy --slow "${verify[@]}") \
    | grep -vE "^Warning|^ *-->|^ *\||^ *[0-9]+ \||^$" || status=$?
after="$(stat -c %Y "$record" 2>/dev/null || echo 0)"
[ "$after" -gt "$before" ] || { echo "no new deployment was recorded; .env and $doc are unchanged"; exit 1; }
[ "$status" = 0 ] || echo "forge ended with an error after sending (often verification); continuing with what is on chain"

python3 - "$record" "$env_file" "$doc" "$chain" <<'PY'
import datetime, json, re, subprocess, sys
record, env_file, doc, chain = sys.argv[1:]
run = json.load(open(record))
found = {}
for tx, receipt in zip(run["transactions"], run["receipts"]):
    if tx.get("transactionType") != "CREATE":
        continue
    if receipt["status"] not in ("0x1", 1, "1"):
        sys.exit(f"the transaction that creates {tx['contractName']} failed; .env and {doc} are unchanged")
    address = subprocess.check_output(["cast", "to-check-sum-address", tx["contractAddress"]], text=True).strip()
    found[tx["contractName"]] = (address, tx["hash"], int(receipt["gasUsed"], 16))
names = {"MockUSDT": "MOCK_USDT_ADDRESS", "LevelNFT": "LEVEL_NFT_ADDRESS", "ArcadeVault": "ARCADE_VAULT_ADDRESS"}
if sorted(found) != sorted(names):
    sys.exit(f"expected three new contracts, the record has {sorted(found)}; .env and {doc} are unchanged")

# .env: only the three address lines change.
lines = open(env_file).read().split("\n")
for contract, variable in names.items():
    at = [i for i, line in enumerate(lines) if line.startswith(variable + "=")]
    lines[at[0]] = f"{variable}={found[contract][0]}"
open(env_file, "w").write("\n".join(lines))

explorer = {"25925": "https://testnet.kubscan.com", "96": "https://www.kubscan.com"}.get(chain)
link = lambda kind, value: f"[`{value}`]({explorer}/{kind}/{value})" if explorer else f"`{value}`"
now = datetime.datetime.now()
entry = [f"## {now:%Y-%m-%d %H:%M} · chain {chain} · ใช้อยู่", "", "| Contract | Address | Transaction ที่ deploy | Gas |", "|---|---|---|---|"]
for contract in names:
    address, tx_hash, gas = found[contract]
    entry.append(f"| {contract} | {link('address', address)} | {link('tx', tx_hash)} | {gas:,} |")
entry.append("")
marker = "<!-- ชุดใหม่ถูกเพิ่มใต้บรรทัดนี้โดย just redeploy-fresh -->"
try:
    text = open(doc).read()
except FileNotFoundError:
    text = f"# Contract ที่ deploy แล้ว\n\nชุดที่ `.env` ชี้อยู่มีคำว่า \"ใช้อยู่\" ชุดก่อนหน้าเก็บไว้เพื่ออ้างอิง รายละเอียดของทุก transaction อยู่ใน `contracts/broadcast/`\n\n{marker}\n"
if marker not in text:
    sys.exit(f"{doc} has lost its marker line; .env is updated, add the new addresses to the document by hand")
text = re.sub(rf"^(## .* · chain {chain}) · ใช้อยู่$", rf"\1 · เลิกใช้ {now:%Y-%m-%d}", text, flags=re.M)
open(doc, "w").write(text.replace(marker, marker + "\n\n" + "\n".join(entry).rstrip(), 1))
print(f"\nnew set (written to {env_file} and {doc}):")
for contract, variable in names.items():
    print(f"  {variable}={found[contract][0]}")
PY
echo
echo "Next: restart the server so it uses the new set (on the Lighthouse server, put the same"
echo "three addresses in /etc/beatmint/env and restart beatmint). Levels and plays start at #1."
echo "Levels minted on the old set are not carried over. Test USDT is a new token too."
