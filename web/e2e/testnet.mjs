// One whole round on the chain the running server points at (meant for KUB testnet):
// make a song (MOCK_AI) → build the beatmap with the real engine → mint → guests pay, play
// like people, submit → wait until the round can close → close → claim → creator withdraws.
// Prints gas, cost and time of every step and how many guests the relayer's balance carries.
//
// The creator is the wallet of DEPLOYER_PRIVATE_KEY (it needs gas: mint, closeRound and
// withdraw have no relayed form). The key is read from the environment and never printed.
// Guests are new throwaway wallets whose gas the server's relayer pays.
// Run by `just testnet-e2e`. TESTNET_PLAYERS=3 sends more guests through, one after another.
import { readFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, defineChain, formatEther, formatUnits, http, keccak256, parseAbi, parseEventLogs } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { beatmapHash, generateBeatmap, initSync, withAudio } from '../src/engine-wasm/beatmint_engine.js'

const SERVER = process.env.E2E_SERVER_URL ?? 'http://localhost:8787'
const PLAYERS = Number(process.env.TESTNET_PLAYERS ?? 1)
const PROMPT = process.env.TESTNET_PROMPT ?? `testnet check ${new Date().toISOString()}`

const all = await (await fetch(`${SERVER}/api/config`)).json()
const config = all.chain
if (!config) throw new Error('the server has no chain: set the contract addresses and keys in .env')
if (all.ai !== 'mock') throw new Error('start the server with MOCK_AI=1: this check must not spend AI credits')
if (all.mintBlocked) throw new Error(`minting is blocked (${all.mintBlocked}): start the server with ALLOW_TEMPORARY_TOKEN_URI=1`)
if (!config.relayer) throw new Error('the server has no relayer: set RELAYER_PRIVATE_KEY in .env')
const creatorKey = process.env.DEPLOYER_PRIVATE_KEY
if (!creatorKey) throw new Error('DEPLOYER_PRIVATE_KEY is not set (the level creator needs gas)')
let creator
try {
  creator = privateKeyToAccount(creatorKey.startsWith('0x') ? creatorKey : `0x${creatorKey}`)
} catch {
  throw new Error('DEPLOYER_PRIVATE_KEY is not a valid private key')
}

const rpcUrl = process.env.E2E_RPC_URL ?? (config.rpcUrl.startsWith('/') ? `${SERVER}${config.rpcUrl}` : config.rpcUrl)
const chain = defineChain({ id: config.chainId, name: `chain ${config.chainId}`, nativeCurrency: { name: 'KUB', symbol: 'tKUB', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } })
const client = createPublicClient({ chain, transport: http(rpcUrl) })
const wallet = createWalletClient({ account: creator, chain, transport: http(rpcUrl) })
const legacy = config.txType === 'legacy'

const vault = {
  address: config.vault,
  abi: parseAbi([
    'struct Entry { address player; uint256 score; }',
    'struct Round { uint256 pool; uint64 startedAt; bool closed; bool claimed; address winner; }',
    'function playFee() view returns (uint256)',
    'function minRoundDuration() view returns (uint256)',
    'function playNonces(address) view returns (uint256)',
    'function currentRound(uint256) view returns (uint256)',
    'function withdrawable(address) view returns (uint256)',
    'function roundInfo(uint256, uint256) view returns (Round)',
    'function leaderboard(uint256, uint256) view returns (Entry[])',
    'function closeRound(uint256 levelId)',
    'function withdraw()',
  ]),
}
const levels = {
  address: config.levels,
  abi: parseAbi(['function mint(string uri, bytes32 beatmapHash) returns (uint256 levelId)', 'event LevelMinted(uint256 indexed levelId, address indexed creator, bytes32 indexed beatmapHash, string uri)']),
}
const usdt = { address: config.usdt, abi: parseAbi(['function balanceOf(address) view returns (uint256)']) }
const usdtOf = (address) => client.readContract({ ...usdt, functionName: 'balanceOf', args: [address] })
const gasCoinOf = (address) => client.getBalance({ address })

const rows = []
const explorer = (hash) => (config.explorerUrl ? `${config.explorerUrl}/tx/${hash}` : hash)
/** Records one step: who paid, how long it took, gas and cost. */
function record(step, payer, ms, { gas, cost, hashes = [] }) {
  rows.push({ step, payer, ms, gas, cost, hashes })
  const gasText = gas === undefined ? '' : `${String(gas).padStart(8)} gas  `
  console.log(`  ${step.padEnd(26)} ${payer.padEnd(8)} ${String(Math.round(ms)).padStart(6)} ms  ${gasText}${formatEther(cost).padStart(12)} tKUB  ${hashes.map(explorer).join(' ')}`)
}
async function receiptOf(hash) {
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`)
  return receipt
}
/** A transaction from the creator's wallet. */
async function creatorTx(step, request) {
  const t0 = performance.now()
  const hash = await wallet.writeContract({ ...request, ...(legacy ? { type: 'legacy' } : {}) })
  const receipt = await receiptOf(hash)
  record(step, 'creator', performance.now() - t0, { gas: receipt.gasUsed, cost: receipt.gasUsed * receipt.effectiveGasPrice, hashes: [hash] })
  return receipt
}
/** A request the relayer pays for; cost is what left the relayer's balance. */
async function relayed(step, path, body) {
  const before = await gasCoinOf(config.relayer)
  const t0 = performance.now()
  const response = await fetch(`${SERVER}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${path}: ${response.status} ${reply.error ?? ''} ${reply.message ?? ''}`)
  const ms = performance.now() - t0
  let gas
  if (reply.txHash) gas = (await receiptOf(reply.txHash)).gasUsed
  // Public RPCs can lag a block behind the receipt.
  let cost = 0n
  for (let attempt = 0; attempt < 20 && cost === 0n; attempt++) {
    cost = before - (await gasCoinOf(config.relayer))
    if (cost === 0n) await new Promise((resolve) => setTimeout(resolve, 500))
  }
  record(step, 'relayer', ms, { gas, cost, hashes: reply.txHash ? [reply.txHash] : [] })
  return { reply, cost }
}
const check = (ok, text) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`)
  if (!ok) process.exitCode = 1
}

try {
  const fee = await client.readContract({ ...vault, functionName: 'playFee' })
  const minRound = await client.readContract({ ...vault, functionName: 'minRoundDuration' })
  const [creatorGas0, relayerGas0] = await Promise.all([gasCoinOf(creator.address), gasCoinOf(config.relayer)])
  console.log(`chain ${config.chainId} · ${legacy ? 'legacy' : 'EIP-1559'} fees · vault ${config.vault}`)
  console.log(`creator ${creator.address} ${formatEther(creatorGas0)} tKUB · relayer ${config.relayer} ${formatEther(relayerGas0)} tKUB · ${PLAYERS} guest(s)\n`)

  // 1. A song from the mock AI, turned into a level by the same engine the browser runs.
  let t0 = performance.now()
  const stream = await (await fetch(`${SERVER}/api/songs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: PROMPT }) })).text()
  const done = stream.split(/\r?\n\r?\n/).find((block) => /^event: ?done$/m.test(block))
  if (!done) throw new Error(`the song request did not finish: ${stream.slice(0, 200)}`)
  const { plan, audioUrl } = JSON.parse(done.match(/^data: ?(.*)$/m)[1])
  const audio = new Uint8Array(await (await fetch(`${SERVER}${audioUrl}`)).arrayBuffer())
  const view = new DataView(audio.buffer)
  let at = 12
  let sampleRate = 0
  let channels = 1
  let pcm
  while (at + 8 <= audio.length) {
    const id = String.fromCharCode(...audio.subarray(at, at + 4))
    const size = view.getUint32(at + 4, true)
    if (id === 'fmt ') {
      if (view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 22, true) !== 16) throw new Error('the mock song is not 16-bit PCM')
      channels = view.getUint16(at + 10, true)
      sampleRate = view.getUint32(at + 12, true)
    } else if (id === 'data') {
      const frames = Math.floor(size / 2 / channels)
      pcm = new Float32Array(frames)
      for (let frame = 0; frame < frames; frame++) {
        let sum = 0
        for (let channel = 0; channel < channels; channel++) sum += view.getInt16(at + 8 + (frame * channels + channel) * 2, true)
        pcm[frame] = sum / channels / 32768
      }
    }
    at += 8 + size + (size % 2)
  }
  if (!pcm || !sampleRate) throw new Error('the mock song is not a WAV file')
  initSync({ module: readFileSync(new URL('../src/engine-wasm/beatmint_engine_bg.wasm', import.meta.url)) })
  // The beatmap names the song file it is uploaded with; the server takes no other.
  const json = withAudio(generateBeatmap(pcm, sampleRate, ['easy', 'normal', 'hard'].indexOf(plan.difficulty)), audio)
  const beatmap = JSON.parse(json)
  const hash = beatmapHash(json)
  const saved = await fetch(`${SERVER}/api/levels/${hash}/beatmap`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: plan.title, beatmap }) })
  if (!saved.ok) throw new Error(`level upload: ${saved.status} ${await saved.text()}`)
  const { tokenUri } = await saved.json()
  const stored = await fetch(`${SERVER}/api/levels/${hash}/audio`, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: audio })
  if (!stored.ok) throw new Error(`audio upload: ${stored.status} ${await stored.text()}`)
  record('song + beatmap + upload', '-', performance.now() - t0, { cost: 0n })
  console.log(`    "${plan.title}" · ${beatmap.notes.length} notes · ${Math.round(beatmap.durationMs / 1000)} s · token URI ${tokenUri}`)

  // 2. Mint.
  const minted = await creatorTx('mint level', { ...levels, functionName: 'mint', args: [tokenUri, hash] })
  const levelId = parseEventLogs({ abi: levels.abi, eventName: 'LevelMinted', logs: minted.logs })[0].args.levelId
  console.log(`    level #${levelId}`)
  const round = await client.readContract({ ...vault, functionName: 'currentRound', args: [levelId] })

  // 3. Guests: join, pay, play, submit.
  const relayerUsdt0 = await usdtOf(config.relayer)
  const domain = { name: 'BeatMint', version: '1', chainId: config.chainId, verifyingContract: config.vault }
  const guests = []
  for (let index = 0; index < PLAYERS; index++) {
    const guest = privateKeyToAccount(generatePrivateKey())
    const label = PLAYERS > 1 ? ` (guest ${index + 1})` : ''
    const deadline = (await client.getBlock()).timestamp + 900n
    // Mainnet (sponsoredPlay): the relayer pays the fee itself, so there is no faucet and no permit.
    const permit = config.sponsoredPlay ? null : await guest.signTypedData({
      domain: { name: 'Mock USDT', version: '1', chainId: config.chainId, verifyingContract: config.usdt },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: guest.address, spender: config.vault, value: 2n ** 256n - 1n, nonce: 0n, deadline },
    })
    const setup = config.sponsoredPlay ? { cost: 0n } : await relayed(`faucet + permit${label}`, '/api/guest/setup', {
      player: guest.address,
      permit: { deadline: Number(deadline), v: parseInt(permit.slice(130), 16), r: `0x${permit.slice(2, 66)}`, s: `0x${permit.slice(66, 130)}` },
    })
    const nonce = await client.readContract({ ...vault, functionName: 'playNonces', args: [guest.address] })
    const playSignature = await guest.signTypedData({
      domain,
      types: { Play: [{ name: 'player', type: 'address' }, { name: 'levelId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Play',
      message: { player: guest.address, levelId, nonce, deadline },
    })
    const paid = await relayed(`pay to play${label}`, '/api/guest/play', { player: guest.address, levelId: Number(levelId), deadline: Number(deadline), signature: playSignature })
    const playId = paid.reply.playId

    // A person, not a machine: timing spread, some skipped notes. Later guests play better,
    // so each new score lands on top of the leaderboard (the most expensive place).
    let seed = 1000 + index * 7919
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const spread = Math.max(12, 60 - index * 5)
    const skip = Math.max(0.02, 0.3 - index * 0.03)
    const inputLog = beatmap.notes
      .filter(() => random() >= skip)
      .map((note) => ({ tMs: Math.max(0, note.tMs + Math.round((random() + random() + random() - 1.5) * spread)), lane: note.lane }))
      .sort((a, b) => a.tMs - b.tMs)
    const packed = new Uint8Array(inputLog.length * 5)
    const packedView = new DataView(packed.buffer)
    inputLog.forEach((event, i) => (packedView.setInt32(i * 5, event.tMs), packedView.setUint8(i * 5 + 4, event.lane)))
    const playerSignature = await guest.signTypedData({
      domain,
      types: { ScoreClaim: [{ name: 'playId', type: 'uint256' }, { name: 'levelId', type: 'uint256' }, { name: 'logHash', type: 'bytes32' }] },
      primaryType: 'ScoreClaim',
      message: { playId: BigInt(playId), levelId, logHash: keccak256(packed) },
    })
    t0 = performance.now()
    const scored = await fetch(`${SERVER}/api/scores`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ playId, levelId: Number(levelId), player: guest.address, inputLog, playerSignature, auto: false, debug: false }) })
    const ticket = await scored.json().catch(() => ({}))
    if (!scored.ok) throw new Error(`/api/scores: ${scored.status} ${ticket.error ?? ''} ${ticket.message ?? ''}`)
    record(`score check${label}`, '-', performance.now() - t0, { cost: 0n })
    const submitted = await relayed(`submit score${label}`, '/api/guest/score', { playId: ticket.playId, score: ticket.score, deadline: ticket.deadline, signature: ticket.signature })
    guests.push({ account: guest, score: BigInt(ticket.score), first: setup.cost + paid.cost + submitted.cost, again: paid.cost + submitted.cost })
    console.log(`    guest ${guest.address} · play #${playId} · score ${ticket.score}`)
  }

  // 4. The round can close minRoundDuration after its first payment.
  const info = await client.readContract({ ...vault, functionName: 'roundInfo', args: [levelId, round] })
  const closableAt = info.startedAt + minRound
  t0 = performance.now()
  while ((await client.getBlock()).timestamp < closableAt) await new Promise((resolve) => setTimeout(resolve, 3000))
  record(`wait for round (${minRound} s)`, '-', performance.now() - t0, { cost: 0n })
  const board = await client.readContract({ ...vault, functionName: 'leaderboard', args: [levelId, round] })
  const winner = guests.reduce((best, guest) => (guest.score > best.score ? guest : best))
  const creatorUsdt0 = await usdtOf(creator.address)
  const winnerUsdt0 = await usdtOf(winner.account.address)
  await creatorTx('close round', { ...vault, functionName: 'closeRound', args: [levelId] })
  const claim = await relayed('claim prize', '/api/guest/claim', { player: winner.account.address, levelId: Number(levelId), round: Number(round) })
  const owed = await client.readContract({ ...vault, functionName: 'withdrawable', args: [creator.address] })
  await creatorTx('creator withdraw', { ...vault, functionName: 'withdraw' })

  // 5. What the chain ended up with.
  console.log('')
  const pool = (fee * 3000n * BigInt(PLAYERS)) / 10000n
  const after = await client.readContract({ ...vault, functionName: 'roundInfo', args: [levelId, round] })
  check(board.length === Math.min(10, PLAYERS) && board[0].player === winner.account.address && board[0].score === winner.score, `leaderboard: ${board.length} entr${board.length === 1 ? 'y' : 'ies'}, top score ${board[0]?.score} by the best guest`)
  check(board.every((entry, i) => i === 0 || board[i - 1].score >= entry.score), 'leaderboard is sorted')
  check(after.closed && after.claimed && after.winner === winner.account.address, 'round is closed, claimed, winner recorded')
  check((await usdtOf(winner.account.address)) - winnerUsdt0 === pool, `winner received the pool: ${formatUnits(pool, 6)} USDT (30%)`)
  check(owed >= fee * BigInt(PLAYERS) - pool && (await usdtOf(creator.address)) - creatorUsdt0 === owed, `creator withdrew ${formatUnits(owed, 6)} USDT (70% of this round${owed > fee * BigInt(PLAYERS) - pool ? ' plus earlier earnings' : ''})`)
  check((await client.readContract({ ...vault, functionName: 'withdrawable', args: [creator.address] })) === 0n, 'nothing left to withdraw')
  if (config.sponsoredPlay) {
    check(relayerUsdt0 - (await usdtOf(config.relayer)) === fee * BigInt(PLAYERS), `the relayer paid every play fee: ${formatUnits(fee * BigInt(PLAYERS), 6)} USDT for ${PLAYERS} play(s) at ${formatUnits(fee, 6)}`)
    const others = await Promise.all(guests.filter((guest) => guest !== winner).map((guest) => usdtOf(guest.account.address)))
    check(others.every((balance) => balance === 0n), 'guests who did not win hold no USDT and paid none')
  }
  const guestGas = await Promise.all(guests.map((guest) => gasCoinOf(guest.account.address)))
  check(guestGas.every((balance) => balance === 0n), 'no guest ever held gas coin')

  // 6. What it cost.
  const [creatorGas1, relayerGas1] = await Promise.all([gasCoinOf(creator.address), gasCoinOf(config.relayer)])
  const first = guests.reduce((worst, guest) => (guest.first > worst ? guest.first : worst), 0n)
  const again = guests.reduce((worst, guest) => (guest.again > worst ? guest.again : worst), 0n)
  const info2 = await (await fetch(`${SERVER}/api/relayer`)).json()
  const low = BigInt(info2.lowBalanceWei)
  console.log(`\ncreator spent ${formatEther(creatorGas0 - creatorGas1)} tKUB, has ${formatEther(creatorGas1)} left`)
  console.log(`relayer spent ${formatEther(relayerGas0 - relayerGas1)} tKUB, has ${formatEther(relayerGas1)} left`)
  console.log(`relayer cost per guest: first play ${formatEther(first)} tKUB (faucet, permit, pay, score) · each further play ${formatEther(again)} tKUB · one prize claim per round ${formatEther(claim.cost)} tKUB`)
  console.log('  (the highest of this run; a score that goes to the top of a full leaderboard uses up to 95,000 more gas than the first score of a round)')
  console.log(`what is left carries ${relayerGas1 / first} first plays (${relayerGas1 > low ? (relayerGas1 - low) / first : 0n} before the low-balance warning at ${formatEther(low)} tKUB)`)
  console.log(process.exitCode ? '\nTESTNET ROUND FAILED' : '\nTESTNET ROUND PASSED')
} catch (error) {
  // Never the key: viem errors name the account by address only.
  console.error(`\nTESTNET ROUND FAILED: ${String(error.shortMessage ?? error.message).replaceAll(creatorKey, '[key]')}`)
  process.exitCode = 1
}
