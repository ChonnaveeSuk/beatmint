// Sends gas coin from the deployer wallet to another address (for example a MetaMask wallet
// that needs tKUB). Run by `just fund <address> [amount]`. The key is read from the
// environment and never printed.
import { createPublicClient, createWalletClient, formatEther, http, isAddress, parseEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const [to, amount = '0.2'] = process.argv.slice(2)
const rpc = process.env.KUB_TESTNET_RPC_URL || 'https://rpc-testnet.bitkubchain.io'
const key = process.env.DEPLOYER_PRIVATE_KEY
const fail = (text) => (console.error(text), process.exit(1))
if (!to || !isAddress(to)) fail('usage: just fund <address> [amount]')
if (!/^\d+(\.\d+)?$/.test(amount)) fail(`not an amount: ${amount}`)
if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env')
let account
try {
  account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`)
} catch {
  fail('DEPLOYER_PRIVATE_KEY is not a valid private key')
}
try {
  const client = createPublicClient({ transport: http(rpc) })
  const chainId = await client.getChainId()
  const chain = { id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: 'KUB', symbol: 'tKUB', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }
  const wallet = createWalletClient({ account, chain, transport: http(rpc) })
  const hash = await wallet.sendTransaction({ to, value: parseEther(amount), type: 'legacy' })
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  console.log(`sent ${amount} tKUB from ${account.address} to ${to} on chain ${chainId}: ${receipt.status}, tx ${hash}`)
  console.log(`${to} now has ${formatEther(await client.getBalance({ address: to }))} tKUB · deployer has ${formatEther(await client.getBalance({ address: account.address }))} tKUB`)
} catch (error) {
  fail(`failed: ${String(error.shortMessage ?? error.message).replaceAll(key, '[key]')}`)
}
