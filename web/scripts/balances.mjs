// Prints the gas-coin balance of the wallets whose private keys are in the environment.
// Run by `just balances`, which loads .env. Only addresses and balances are printed:
// a key is never written out, not even in an error message.
import { createPublicClient, formatEther, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// KUB_NETWORK=mainnet looks at KUB Mainnet (chain 96); anything else is the testnet.
const MAINNET = process.env.KUB_NETWORK === 'mainnet'
const RPC = MAINNET
  ? process.env.KUB_MAINNET_RPC_URL || 'https://rpc.bitkubchain.io'
  : process.env.KUB_TESTNET_RPC_URL || 'https://rpc-testnet.bitkubchain.io'
const EXPECTED_CHAIN = MAINNET ? 96 : Number(process.env.KUB_TESTNET_CHAIN_ID || 25925)
const COIN = MAINNET ? 'KUB' : 'tKUB'
const WALLETS = [
  { role: 'deployer', variable: 'DEPLOYER_PRIVATE_KEY', needs: 'deploying the three contracts' },
  { role: 'score signer', variable: 'SCORE_SIGNER_PRIVATE_KEY', needs: 'nothing: it only signs, it never sends a transaction' },
  { role: 'relayer', variable: 'RELAYER_PRIVATE_KEY', needs: 'gas for every guest transaction' },
]

/** The address for a key, or a reason it cannot be used. The key itself never leaves this function. */
export function addressOf(raw) {
  const text = (raw ?? '').trim()
  if (!text) return { problem: 'not set' }
  const key = text.startsWith('0x') ? text : `0x${text}`
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return { problem: 'set, but not a 32-byte hex private key' }
  try {
    return { address: privateKeyToAccount(key).address }
  } catch {
    return { problem: 'set, but not a valid private key' }
  }
}

async function main() {
  const client = createPublicClient({ transport: http(RPC, { timeout: 15_000 }) })
  let chainId
  try {
    chainId = await client.getChainId()
  } catch {
    console.error(`could not reach ${RPC}`)
    process.exit(1)
  }
  console.log(`chain ${chainId} via ${RPC}${chainId === EXPECTED_CHAIN ? '' : `  (expected ${EXPECTED_CHAIN}!)`}`)
  const seen = new Map()
  for (const wallet of WALLETS) {
    const { address, problem } = addressOf(process.env[wallet.variable])
    if (!address) {
      console.log(`${wallet.role.padEnd(13)} ${wallet.variable}: ${problem}`)
      continue
    }
    const balance = await client.getBalance({ address }).catch(() => null)
    const shown = balance === null ? 'balance unavailable' : `${formatEther(balance)} ${COIN}`
    const shared = seen.has(address) ? `  ⚠ same wallet as the ${seen.get(address)}: use separate wallets` : ''
    seen.set(address, wallet.role)
    console.log(`${wallet.role.padEnd(13)} ${address}  ${shown}${shared}`)
    console.log(`${''.padEnd(13)} needs ${COIN} for ${wallet.needs}`)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
