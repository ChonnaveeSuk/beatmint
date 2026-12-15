// KUB Mainnet, once after `just deploy-mainnet`: the relayer approves the vault to take the
// play fees it pays for guests (ArcadeVault.playFor) from its own USDT.
// Run by `just mainnet-approve`. Shows what is there, then asks you to type MAINNET before
// anything is sent. The key is read from the environment and never printed.
import { existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, maxUint256, parseAbi } from 'viem'
import { addressOf } from './balances.mjs'

const rpc = process.env.KUB_MAINNET_RPC_URL || 'https://rpc.bitkubchain.io'
// Paths in the settings are relative to the project folder; this script runs in web/.
const file = new URL(`../../${process.env.MAINNET_DEPLOYMENTS_FILE || process.env.DEPLOYMENTS_FILE || 'deployments/mainnet.json'}`, import.meta.url)
const fail = (text) => (console.error(text), process.exit(1))

if (!existsSync(file)) fail(`${file.pathname} does not exist: deploy first (just deploy-mainnet)`)
const deployment = JSON.parse(readFileSync(file, 'utf8'))
if (deployment.chainId !== 96) fail(`${file.pathname} is not a deployment on chain 96`)
const key = (process.env.RELAYER_PRIVATE_KEY ?? '').trim()
const { address: relayer, problem } = addressOf(key)
if (!relayer) fail(`RELAYER_PRIVATE_KEY: ${problem}`)

const token = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  // No return value is declared: USDT-style tokens return nothing from approve.
  'function approve(address spender, uint256 amount)',
])
const vaultAbi = parseAbi(['function playFee() view returns (uint256)', 'function relayer() view returns (address)', 'function usdt() view returns (address)'])

const client = createPublicClient({ transport: http(rpc, { timeout: 20_000 }) })
const chainId = await client.getChainId().catch(() => fail(`could not reach ${rpc}`))
if (chainId !== 96) fail(`${rpc} answers with chain ${chainId}, not KUB Mainnet (96): nothing was sent`)
const usdt = { address: deployment.usdt, abi: token }
const vault = { address: deployment.arcadeVault, abi: vaultAbi }
const [balance, allowance, decimals, symbol, fee, appointed, vaultToken, gas] = await Promise.all([
  client.readContract({ ...usdt, functionName: 'balanceOf', args: [relayer] }),
  client.readContract({ ...usdt, functionName: 'allowance', args: [relayer, vault.address] }),
  client.readContract({ ...usdt, functionName: 'decimals' }),
  client.readContract({ ...usdt, functionName: 'symbol' }),
  client.readContract({ ...vault, functionName: 'playFee' }),
  client.readContract({ ...vault, functionName: 'relayer' }),
  client.readContract({ ...vault, functionName: 'usdt' }),
  client.getBalance({ address: relayer }),
])
const amount = (units) => (units > 2n ** 128n ? 'unlimited' : `${formatUnits(units, decimals)} ${symbol}`)
console.log(`KUB Mainnet (chain 96) via ${rpc}`)
console.log(`relayer   ${relayer} · ${formatEther(gas)} KUB · ${amount(balance)}`)
console.log(`vault     ${vault.address} · play fee ${amount(fee)} · accepts playFor from ${appointed}`)
console.log(`token     ${usdt.address} (${symbol}, ${decimals} decimals)`)
console.log(`allowance ${amount(allowance)} (what the vault may take from the relayer)`)
if (vaultToken.toLowerCase() !== usdt.address.toLowerCase()) fail('the vault uses another token than the deployment file says: nothing was sent')
if (appointed.toLowerCase() !== relayer.toLowerCase()) fail(`the vault's relayer is not this wallet: its owner must call setRelayer(${relayer}) first. Nothing was sent`)
if (allowance >= fee * 1000n) {
  console.log('\nThe allowance is already in place. Nothing was sent.')
  process.exit(0)
}

console.log(`\nThis sends one real transaction on KUB Mainnet from the relayer: approve(vault, unlimited) on ${symbol}.`)
console.log('The vault can then take play fees from the relayer, and only through playFor, which only the relayer can call.')
const prompt = createInterface({ input: process.stdin, output: process.stdout })
const answer = await prompt.question('Type MAINNET to send, anything else to stop: ')
prompt.close()
if (answer !== 'MAINNET') fail('stopped: nothing was sent')

try {
  const { privateKeyToAccount } = await import('viem/accounts')
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`)
  const chain = { id: 96, name: 'KUB Mainnet', nativeCurrency: { name: 'KUB', symbol: 'KUB', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }
  const wallet = createWalletClient({ account, chain, transport: http(rpc) })
  const hash = await wallet.writeContract({ ...usdt, functionName: 'approve', args: [vault.address, maxUint256], type: 'legacy' })
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  const now = await client.readContract({ ...usdt, functionName: 'allowance', args: [relayer, vault.address] })
  console.log(`approve: ${receipt.status}, tx ${hash}`)
  console.log(`allowance is now ${amount(now)}`)
  if (receipt.status !== 'success' || now < fee) process.exit(1)
} catch (error) {
  fail(`failed: ${String(error.shortMessage ?? error.message).replaceAll(key, '[key]')}`)
}
