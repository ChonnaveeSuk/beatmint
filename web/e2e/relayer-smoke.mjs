// One relayed guest setup against whatever chain the running server is on: a new throwaway
// wallet signs a USDT approval, the server's relayer pays the gas for the faucet and the
// permit. Needs no level. Usage: node e2e/relayer-smoke.mjs  (server on E2E_SERVER_URL).
import { createPublicClient, formatEther, http, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const SERVER = process.env.E2E_SERVER_URL ?? 'http://localhost:8787'
const all = await (await fetch(`${SERVER}/api/config`)).json()
const config = all.chain
const rpc = process.env.E2E_RPC_URL ?? (config.rpcUrl.startsWith('/') ? `${SERVER}${config.rpcUrl}` : config.rpcUrl)
const client = createPublicClient({ transport: http(rpc) })
const usdt = { address: config.usdt, abi: parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function nonces(address) view returns (uint256)']) }

const relayer = await (await fetch(`${SERVER}/api/relayer`)).json().catch(() => null)
console.log(`chain ${config.chainId} · vault ${config.vault} · mint blocked: ${all.mintBlocked ?? 'no'}`)
if (relayer) console.log('relayer before:', JSON.stringify(relayer))

const guest = privateKeyToAccount(generatePrivateKey())
const deadline = (await client.getBlock()).timestamp + 600n
const signature = await guest.signTypedData({
  domain: { name: 'Mock USDT', version: '1', chainId: config.chainId, verifyingContract: config.usdt },
  types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
  primaryType: 'Permit',
  message: { owner: guest.address, spender: config.vault, value: 2n ** 256n - 1n, nonce: 0n, deadline },
})
const started = performance.now()
const response = await fetch(`${SERVER}/api/guest/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ player: guest.address, permit: { deadline: Number(deadline), v: parseInt(signature.slice(130), 16), r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}` } }),
})
const reply = await response.json().catch(() => ({}))
console.log(`guest ${guest.address}: HTTP ${response.status} ${JSON.stringify(reply)} in ${Math.round(performance.now() - started)} ms`)
const [balance, allowance, gas] = await Promise.all([
  client.readContract({ ...usdt, functionName: 'balanceOf', args: [guest.address] }),
  client.readContract({ ...usdt, functionName: 'allowance', args: [guest.address, config.vault] }),
  client.getBalance({ address: guest.address }),
])
console.log(`guest USDT ${Number(balance) / 1e6} · allowance for vault ${allowance > 0n ? 'set' : 'none'} · guest gas coin ${formatEther(gas)}`)
const ok = response.ok && reply.funded && reply.approved && balance === 100_000_000n && allowance > 0n && gas === 0n
console.log(ok ? 'PASS: the relayer paid for both transactions' : 'FAIL')
process.exit(ok ? 0 : 1)
