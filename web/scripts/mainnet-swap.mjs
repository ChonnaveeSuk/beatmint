// KUB Mainnet: the relayer swaps some of its KUB for USDT on KUBLERX (a Uniswap V3 fork), so
// it can pay the guests' play fees. Run by `just mainnet-swap`. Shows a real quote and the
// balances, then asks you to type MAINNET before anything is sent. The KUB goes in as the
// transaction's value (the router wraps it to KKUB); the USDT comes back to the relayer.
// MAINNET_SWAP_KUB sets the amount (default 0.3), MAINNET_SWAP_SLIPPAGE_PERCENT the room
// under the quote (default 3). The key is read from the environment and never printed.
import { createInterface } from 'node:readline/promises'
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { addressOf } from './balances.mjs'

// Addresses from the Builder Hub kit (kits/defi-master.md); the pool itself confirms the
// two tokens and the fee below before anything is sent.
const ROUTER = '0x6A37687F06780ee8B1b8634b7f7c053cCc58672a'
const QUOTER = '0x63661462C66f13eD121f394Dc57726c1c33672de'
const POOL = '0x7b7c3eF4dD11B2C994E5d93468F1E9586713bF0B'
const USDT = '0x21CdC3706B8C7B1836Df0E533Dd884069521350B'
const FEE = 500

const rpc = process.env.KUB_MAINNET_RPC_URL || 'https://rpc.bitkubchain.io'
const fail = (text) => (console.error(text), process.exit(1))
// A failed read ends with one line, not a stack trace; the key is never part of it.
process.on('uncaughtException', (error) => fail(`failed, nothing was sent: ${String(error.shortMessage ?? error.message).split('\n')[0]} ${error.details ?? ''}`))
const kubText = (process.env.MAINNET_SWAP_KUB || '0.3').trim()
if (!/^\d+(\.\d+)?$/.test(kubText) || Number(kubText) <= 0) fail(`MAINNET_SWAP_KUB is not an amount: ${kubText}`)
const slippage = Number(process.env.MAINNET_SWAP_SLIPPAGE_PERCENT || 3)
if (!(slippage > 0 && slippage <= 20)) fail('MAINNET_SWAP_SLIPPAGE_PERCENT must be above 0 and at most 20')
const amountIn = parseEther(kubText)
const key = (process.env.RELAYER_PRIVATE_KEY ?? '').trim()
const { address: relayer, problem } = addressOf(key)
if (!relayer) fail(`RELAYER_PRIVATE_KEY: ${problem}`)

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)'])
const pool = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)', 'function fee() view returns (uint24)'])
const router = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function WETH9() view returns (address)',
])
const quoter = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])

const client = createPublicClient({ transport: http(rpc, { timeout: 20_000 }) })
const chainId = await client.getChainId().catch(() => fail(`could not reach ${rpc}`))
if (chainId !== 96) fail(`${rpc} answers with chain ${chainId}, not KUB Mainnet (96): nothing was sent`)
const same = (a, b) => a.toLowerCase() === b.toLowerCase()
const [token0, token1, poolFee, kkub, decimals] = await Promise.all([
  client.readContract({ address: POOL, abi: pool, functionName: 'token0' }),
  client.readContract({ address: POOL, abi: pool, functionName: 'token1' }),
  client.readContract({ address: POOL, abi: pool, functionName: 'fee' }),
  client.readContract({ address: ROUTER, abi: router, functionName: 'WETH9' }),
  client.readContract({ address: USDT, abi: erc20, functionName: 'decimals' }),
])
// KKUB is whatever the pool holds besides USDT, and must be what the router wraps KUB into.
const other = same(token0, USDT) ? token1 : same(token1, USDT) ? token0 : fail('the pool does not hold USDT: nothing was sent')
if (!same(other, kkub)) fail('the pool\'s other token is not the router\'s wrapped KUB: nothing was sent')
if (poolFee !== FEE) fail(`the pool's fee is ${poolFee}, not ${FEE}: nothing was sent`)

const balances = async () => Promise.all([client.getBalance({ address: relayer }), client.readContract({ address: USDT, abi: erc20, functionName: 'balanceOf', args: [relayer] })])
const usdt = (units) => `${formatUnits(units, decimals)} USDT`
const [kub0, usdt0] = await balances()
const { result: quote } = await client.simulateContract({ address: QUOTER, abi: quoter, functionName: 'quoteExactInputSingle', args: [{ tokenIn: kkub, tokenOut: USDT, amountIn, fee: FEE, sqrtPriceLimitX96: 0n }] })
const quoted = quote[0]
const minimum = (quoted * BigInt(Math.round((100 - slippage) * 100))) / 10_000n
if (minimum <= 0n) fail('the quote is too small to protect against slippage: nothing was sent')

console.log(`KUB Mainnet (chain 96) via ${rpc}`)
console.log(`relayer   ${relayer}`)
console.log(`before    ${formatEther(kub0)} KUB · ${usdt(usdt0)}`)
console.log(`swap      ${kubText} KUB -> USDT on KUBLERX (KKUB ${kkub}, pool fee 0.05%)`)
console.log(`quote     ${usdt(quoted)} now (1 KUB = ${formatUnits((quoted * 10n ** 18n) / amountIn, decimals)} USDT)`)
console.log(`minimum   ${usdt(minimum)} (${slippage}% under the quote; less than this and the swap is undone)`)
const gasPrice = await client.getGasPrice()
if (kub0 < amountIn + 300_000n * gasPrice) fail(`the relayer does not hold ${kubText} KUB plus gas: nothing was sent`)
console.log(`after     about ${formatEther(kub0 - amountIn)} KUB (less the gas) · about ${usdt(usdt0 + quoted)}`)

console.log(`\nThis sends one real transaction on KUB Mainnet and spends ${kubText} real KUB from the relayer.`)
const prompt = createInterface({ input: process.stdin, output: process.stdout })
const answer = await prompt.question('Type MAINNET to send, anything else to stop: ')
prompt.close()
if (answer !== 'MAINNET') fail('stopped: nothing was sent')

try {
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`)
  const chain = { id: 96, name: 'KUB Mainnet', nativeCurrency: { name: 'KUB', symbol: 'KUB', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }
  const wallet = createWalletClient({ account, chain, transport: http(rpc) })
  const deadline = (await client.getBlock()).timestamp + 600n
  const request = { address: ROUTER, abi: router, functionName: 'exactInputSingle', value: amountIn, type: 'legacy', gasPrice, args: [{ tokenIn: kkub, tokenOut: USDT, fee: FEE, recipient: relayer, deadline, amountIn, amountOutMinimum: minimum, sqrtPriceLimitX96: 0n }] }
  // Simulated first: a swap that would fail costs nothing.
  await client.simulateContract({ ...request, account })
  const hash = await wallet.writeContract(request)
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  const [kub1, usdt1] = await balances()
  console.log(`swap: ${receipt.status} · https://www.kubscan.com/tx/${hash}`)
  console.log(`after     ${formatEther(kub1)} KUB · ${usdt(usdt1)}  (received ${usdt(usdt1 - usdt0)}, spent ${formatEther(kub0 - kub1)} KUB with gas)`)
  if (receipt.status !== 'success' || usdt1 - usdt0 < minimum) process.exit(1)
} catch (error) {
  fail(`failed, nothing was swapped: ${String(error.shortMessage ?? error.message).replaceAll(key, '[key]')}`)
}
