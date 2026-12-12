// Load test for a room playing together: N guests join, pay, send their runs for signing
// and submit, all at once, through the server's relayer. Run by `just load` after flow.mjs,
// which leaves level 1 behind. Prints how long each step took per guest.
import { createPublicClient, http, keccak256, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const SERVER = process.env.E2E_SERVER_URL ?? 'http://localhost:8787'
const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const RPC = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8545'
const PLAYERS = Number(process.env.LOAD_PLAYERS ?? 50)
const LEVEL = Number(process.env.E2E_LEVEL ?? 1)

const config = (await (await fetch(`${SERVER}/api/config`)).json()).chain
const client = createPublicClient({ transport: http(RPC) })
const vaultAbi = parseAbi([
  'struct Entry { address player; uint256 score; }',
  'function playNonces(address) view returns (uint256)',
  'function currentRound(uint256) view returns (uint256)',
  'function leaderboard(uint256, uint256) view returns (Entry[])',
  'function totalPlays() view returns (uint256)',
])
const levelsAbi = parseAbi(['function beatmapHashOf(uint256) view returns (bytes32)'])
const vault = { address: config.vault, abi: vaultAbi }

const post = async (path, body) => {
  const response = await fetch(`${SERVER}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${path}: ${response.status} ${reply.error ?? ''} ${reply.message ?? ''}`)
  return reply
}

/** Runs `step` for every guest at once; returns results and per-guest durations. */
async function all(name, guests, step) {
  const started = performance.now()
  const times = []
  const outcomes = await Promise.allSettled(
    guests.map(async (guest, index) => {
      const t0 = performance.now()
      const value = await step(guest, index)
      times.push(performance.now() - t0)
      return value
    }),
  )
  const failed = outcomes.filter((outcome) => outcome.status === 'rejected')
  times.sort((a, b) => a - b)
  const at = (q) => (times.length ? Math.round(times[Math.min(times.length - 1, Math.floor(q * times.length))]) : 0)
  console.log(
    `  ${name.padEnd(28)} ok ${String(outcomes.length - failed.length).padStart(3)}/${outcomes.length}  p50 ${String(at(0.5)).padStart(5)} ms  p95 ${String(at(0.95)).padStart(5)} ms  max ${String(at(1)).padStart(5)} ms  all done in ${Math.round(performance.now() - started)} ms`,
  )
  if (failed.length) {
    const reasons = [...new Set(failed.map((outcome) => String(outcome.reason?.message ?? outcome.reason)))]
    throw new Error(`${name}: ${failed.length} of ${outcomes.length} failed: ${reasons.slice(0, 3).join(' | ')}`)
  }
  return outcomes.map((outcome) => outcome.value)
}

const domain = { name: 'BeatMint', version: '1', chainId: config.chainId, verifyingContract: config.vault }
const sign = {
  permit: (account, deadline) =>
    account.signTypedData({
      domain: { name: 'Mock USDT', version: '1', chainId: config.chainId, verifyingContract: config.usdt },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: account.address, spender: config.vault, value: 2n ** 256n - 1n, nonce: 0n, deadline },
    }),
  play: (account, nonce, deadline) =>
    account.signTypedData({
      domain,
      types: { Play: [{ name: 'player', type: 'address' }, { name: 'levelId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Play',
      message: { player: account.address, levelId: BigInt(LEVEL), nonce, deadline },
    }),
}

try {
  console.log(`${PLAYERS} guests on level ${LEVEL} · server ${SERVER} · chain ${config.chainId}`)
  const hash = await client.readContract({ address: config.levels, abi: levelsAbi, functionName: 'beatmapHashOf', args: [BigInt(LEVEL)] })
  const beatmap = await (await fetch(`${SERVER}/api/levels/${hash}/beatmap.json`)).json()
  const playsBefore = await client.readContract({ ...vault, functionName: 'totalPlays' })
  const deadline = (await client.getBlock()).timestamp + 600n
  const guests = Array.from({ length: PLAYERS }, () => privateKeyToAccount(generatePrivateKey()))
  const wallStart = performance.now()

  await all('level download (map + audio)', guests, async () => {
    const [map, audio] = await Promise.all([fetch(`${WEB}/api/levels/${hash}/beatmap.json`), fetch(`${WEB}/api/levels/${hash}/audio.webm`)])
    if (!map.ok || !audio.ok) throw new Error(`HTTP ${map.status}/${audio.status}`)
    await Promise.all([map.arrayBuffer(), audio.arrayBuffer()])
  })

  await all('setup (faucet + permit)', guests, async (guest) => {
    const signature = await sign.permit(guest, deadline)
    const v = parseInt(signature.slice(130), 16)
    return post('/api/guest/setup', { player: guest.address, permit: { deadline: Number(deadline), v, r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}` } })
  })

  const plays = await all('pay to play', guests, async (guest) => {
    const signature = await sign.play(guest, 0n, deadline)
    return post('/api/guest/play', { player: guest.address, levelId: LEVEL, deadline: Number(deadline), signature })
  })
  if (new Set(plays.map((play) => play.playId)).size !== PLAYERS) throw new Error('two guests were given the same play id')

  // With BOSS_MODE=1 these plays are a raid: watch its stream the way the host screen does.
  const bossMode = (await (await fetch(`${SERVER}/api/config`)).json()).bossMode === true
  let raidBefore = null
  const raidEvents = []
  const raidStream = new AbortController()
  if (bossMode) {
    raidBefore = await (await fetch(`${SERVER}/api/raid/${LEVEL}`)).json()
    const response = await fetch(`${WEB}/api/raid/${LEVEL}/events`, { signal: raidStream.signal })
    if (!response.ok) throw new Error(`raid stream: HTTP ${response.status}`)
    void (async () => {
      let pending = ''
      try {
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          pending += chunk
          const blocks = pending.split('\n\n')
          pending = blocks.pop()
          for (const block of blocks) {
            const data = block.split('\n').find((line) => line.startsWith('data:'))
            if (data) raidEvents.push({ at: performance.now(), raid: JSON.parse(data.slice(5)) })
          }
        }
      } catch {
        // Aborted at the end of the test.
      }
    })()
    await all('raid join', guests, (guest, index) => post('/api/raid/join', { playId: plays[index].playId }))
  }

  // Each guest plays with their own skill: a timing spread and a share of skipped notes.
  const signed = await all('score check + signature', guests, async (guest, index) => {
    let seed = 1000 + index * 7919
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const spread = 10 + (index % 5) * 12
    const skip = 0.02 + (index % 7) * 0.05
    const inputLog = beatmap.notes
      .filter(() => random() >= skip)
      .map((note) => ({ tMs: Math.max(0, note.tMs + Math.round((random() + random() + random() - 1.5) * spread)), lane: note.lane }))
      .sort((a, b) => a.tMs - b.tMs)
    // Packed the same way as web/src/chain/claim.ts.
    const packed = new Uint8Array(inputLog.length * 5)
    const view = new DataView(packed.buffer)
    inputLog.forEach((event, at) => (view.setInt32(at * 5, event.tMs), view.setUint8(at * 5 + 4, event.lane)))
    const claim = {
      domain,
      types: { ScoreClaim: [{ name: 'playId', type: 'uint256' }, { name: 'levelId', type: 'uint256' }, { name: 'logHash', type: 'bytes32' }] },
      primaryType: 'ScoreClaim',
      message: { playId: BigInt(plays[index].playId), levelId: BigInt(LEVEL), logHash: keccak256(packed) },
    }
    if (index === 0) {
      // Another guest tries to have this play scored first; it must not count.
      const stolen = await fetch(`${SERVER}/api/scores`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ playId: plays[0].playId, levelId: LEVEL, player: guest.address, inputLog, playerSignature: await guests[1].signTypedData(claim), auto: false, debug: false }),
      })
      const reply = await stolen.json().catch(() => ({}))
      if (stolen.status !== 403 || reply.error !== 'bad_player_signature') throw new Error(`a score request signed by someone else was not refused: ${stolen.status} ${JSON.stringify(reply)}`)
      console.log('  ok  a score request signed by another guest is refused')
    }
    const playerSignature = await guest.signTypedData(claim)
    return post('/api/scores', { playId: plays[index].playId, levelId: LEVEL, player: guest.address, inputLog, playerSignature, auto: false, debug: false })
  })

  await all('submit score', guests, (_, index) => {
    const ticket = signed[index]
    return post('/api/guest/score', { playId: ticket.playId, score: ticket.score, deadline: ticket.deadline, signature: ticket.signature })
  })
  const wall = Math.round(performance.now() - wallStart)

  const round = await client.readContract({ ...vault, functionName: 'currentRound', args: [BigInt(LEVEL)] })
  await all('leaderboard read via web', guests, async () => {
    const reply = await fetch(`${WEB}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    })
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`)
    await client.readContract({ ...vault, functionName: 'leaderboard', args: [BigInt(LEVEL), round] })
  })

  if (bossMode) {
    const raidAfter = await (await fetch(`${SERVER}/api/raid/${LEVEL}`)).json()
    if (raidAfter.plays - raidBefore.plays !== PLAYERS) throw new Error(`the raid counted ${raidAfter.plays - raidBefore.plays} runs, expected ${PLAYERS}`)
    if (raidAfter.players - raidBefore.players !== PLAYERS) throw new Error(`the raid counted ${raidAfter.players - raidBefore.players} new players, expected ${PLAYERS}`)
    if (!(raidAfter.damage > raidBefore.damage || raidBefore.defeated)) throw new Error(`the raid's damage did not go up: ${raidBefore.damage} → ${raidAfter.damage}`)
    // The stream must reach the same final state, and soon.
    for (let waited = 0; waited < 3000 && raidEvents.at(-1)?.raid.seq !== raidAfter.seq; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50))
    const last = raidEvents.at(-1)
    if (last?.raid.seq !== raidAfter.seq) throw new Error(`the raid stream stopped at seq ${last?.raid.seq}, the raid is at ${raidAfter.seq}`)
    if (!raidEvents.every((event, index) => index === 0 || raidEvents[index - 1].raid.damage <= event.raid.damage)) throw new Error('the raid stream went backwards')
    console.log(`  raid: ${PLAYERS} players joined and ${PLAYERS} runs counted · damage ${raidBefore.damage} → ${raidAfter.damage} of ${raidAfter.maxHp}${raidAfter.defeated ? ' (boss down)' : ''} · the stream sent ${raidEvents.length} events and ended on the same state`)
  }
  raidStream.abort()

  // What the chain ended up with.
  const board = await client.readContract({ ...vault, functionName: 'leaderboard', args: [BigInt(LEVEL), round] })
  const playsAfter = await client.readContract({ ...vault, functionName: 'totalPlays' })
  const best = signed.map((ticket) => ticket.score).filter((score) => score > 0).sort((a, b) => b - a)
  const expectTop = best.slice(0, Math.min(10, board.length)).join(',')
  const problems = []
  if (Number(playsAfter - playsBefore) !== PLAYERS) problems.push(`chain recorded ${playsAfter - playsBefore} plays, expected ${PLAYERS}`)
  if (board.length !== Math.min(10, best.length) && board.length < 10) problems.push(`leaderboard has ${board.length} entries`)
  if (!board.every((entry, index) => index === 0 || board[index - 1].score >= entry.score)) problems.push('leaderboard is not sorted')
  // The round may already hold scores from earlier scripts, so compare only when this run filled it.
  const fromThisRun = board.every((entry) => guests.some((guest) => guest.address === entry.player))
  if (fromThisRun && board.map((entry) => entry.score).join(',') !== expectTop) problems.push(`top scores ${board.map((entry) => entry.score)} do not match the signed ones ${expectTop}`)
  const relayer = await (await fetch(`${SERVER}/api/relayer`)).json()
  console.log(`  join → score on chain for all ${PLAYERS}: ${(wall / 1000).toFixed(1)} s · leaderboard top ${board[0]?.score ?? '-'} · relayer low: ${relayer.low}`)
  if (problems.length) throw new Error(problems.join('; '))

  // A guest who keeps hammering is slowed down, not served.
  const greedy = guests[0]
  let refused = null
  for (let attempt = 1; attempt <= 12 && !refused; attempt++) {
    const nonce = await client.readContract({ ...vault, functionName: 'playNonces', args: [greedy.address] })
    const response = await fetch(`${SERVER}/api/guest/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ player: greedy.address, levelId: LEVEL, deadline: Number(deadline), signature: await sign.play(greedy, nonce, deadline) }),
    })
    if (response.status === 429) refused = attempt
    else if (!response.ok) throw new Error(`spam attempt ${attempt}: HTTP ${response.status}`)
  }
  if (!refused) throw new Error('one guest sent 12 more transactions in a minute without being limited')
  console.log(`  rate limit: the same guest was refused (HTTP 429) on extra transaction ${refused}`)
  console.log('\nLOAD TEST PASSED')
} catch (error) {
  console.error(`\nLOAD TEST FAILED: ${error.message}`)
  process.exitCode = 1
}
