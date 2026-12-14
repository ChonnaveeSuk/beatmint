// Raw material for the Boss Rush backup video (run by `just record-rush-demo`, REAL_AI=1 for
// the real services): the projector screen at 1920x1080 and a phone at 390x844, and a timeline
// beside them:
//   when each scene began (wall clock);
//   every sound each page started and stopped, and the sound itself as the page decoded it
//   from the real file (the level's song, the boss's voice, the announcer, the sound
//   effects), so the edit can put each one back where it was heard;
//   each page's picture as the browser drew it (a JPEG per frame, with the moment it was
//   drawn), so picture and sound share one clock with nothing to line up.
// The story: home → /host, a prompt, the progress while the level is made → the first form
// and the QR code → a phone joins and plays (a bot pressing keys, not AUTO PLAY, so the score
// counts) while other guests join through the API → the phone's result goes up by itself →
// the boss falls → the host closes the round → BOSS 2/3 → BOSS 3/3 → ALL BOSSES DEFEATED.
// `demo-edit.mjs` cuts it into target/demo-video/beatmint-demo.mp4 and the teaser.
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { createPublicClient, http, keccak256, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5183'
const RPC = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8545'
const ROOT = new URL('../../', import.meta.url).pathname
const OUT = `${ROOT}target/demo-video/`
const RAW = `${OUT}raw/`
const PROMPT = process.env.DEMO_PROMPT ?? 'หมอลำ EDM งานวัด บอสสุดท้าย'
const PASSCODE = process.env.HOST_PASSCODE ?? 'e2e-host-passcode'
const HOST = { width: 1920, height: 1080 }
const PHONE = { width: 390, height: 844 }
const PHONE_FRAME = { width: 540, height: 1168 }

await rm(RAW, { recursive: true, force: true })
await mkdir(`${RAW}audio`, { recursive: true })

// The announcer's lines and voices, made ahead of time for the real server (data/commentary),
// so the run asks no language model and voices nothing for them.
if (existsSync(`${ROOT}data/commentary`)) {
  await mkdir(`${ROOT}data/anvil/commentary`, { recursive: true })
  await cp(`${ROOT}data/commentary`, `${ROOT}data/anvil/commentary`, { recursive: true })
}

// With the real services, the song made for this prompt (with its plan, boss and voices) is
// kept in target/demo-video/cache/ and put back before a later take: a retake asks nothing again.
const REAL_AI = process.env.MOCK_AI === '0'
const CACHE = `${OUT}cache/songs`
if (REAL_AI && existsSync(CACHE)) await cp(CACHE, `${ROOT}data/anvil/songs`, { recursive: true })
const keepSongs = async () => {
  if (REAL_AI && existsSync(`${ROOT}data/anvil/songs`)) await cp(`${ROOT}data/anvil/songs`, CACHE, { recursive: true })
}

const marks = []
const startedAt = Date.now()
function mark(name, extra = {}) {
  marks.push({ name, at: Date.now(), ...extra })
  console.log(`  ${((Date.now() - startedAt) / 1000).toFixed(1).padStart(6)} s  ${name}`)
}

async function rpc(method, params = []) {
  const response = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const body = await response.json()
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`)
  return body.result
}

// ---- the other guests, through the API like a phone would (the server replays every run)
const config = (await (await fetch(`${WEB}/api/config`)).json()).chain
const client = createPublicClient({ transport: http(RPC) })
const vault = { address: config.vault, abi: parseAbi(['function playNonces(address) view returns (uint256)']) }
const levels = { address: config.levels, abi: parseAbi(['function beatmapHashOf(uint256) view returns (bytes32)']) }
const domain = { name: 'BeatMint', version: '1', chainId: config.chainId, verifyingContract: config.vault }
const post = async (path, body) => {
  const response = await fetch(`${WEB}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${path}: ${response.status} ${reply.error ?? ''} ${reply.message ?? ''}`)
  return reply
}

/**
 * A person's run: each guest has their own skill (how far off the beat, how many notes they
 * let go by), so the damage board is not one number. The same seed, the same run.
 */
function humanLog(beatmap, seed) {
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
  const spread = 12 + random() * 34
  const missRate = random() * 0.14
  return beatmap.notes
    .filter(() => random() >= missRate)
    .map((note) => ({ tMs: Math.max(0, note.tMs + Math.round((random() + random() + random() - 1.5) * spread)), lane: note.lane }))
    .sort((a, b) => a.tMs - b.tMs)
}

/** A new guest pays through the relayer, joins the raid, has a run scored and put on chain. */
async function guestPlays(levelId, beatmap, seed) {
  const account = privateKeyToAccount(generatePrivateKey())
  const deadline = (await client.getBlock()).timestamp + 600n
  const permit = await account.signTypedData({
    domain: { name: 'Mock USDT', version: '1', chainId: config.chainId, verifyingContract: config.usdt },
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Permit',
    message: { owner: account.address, spender: config.vault, value: 2n ** 256n - 1n, nonce: 0n, deadline },
  })
  await post('/api/guest/setup', { player: account.address, permit: { deadline: Number(deadline), v: parseInt(permit.slice(130), 16), r: `0x${permit.slice(2, 66)}`, s: `0x${permit.slice(66, 130)}` } })
  const nonce = await client.readContract({ ...vault, functionName: 'playNonces', args: [account.address] })
  const signature = await account.signTypedData({
    domain,
    types: { Play: [{ name: 'player', type: 'address' }, { name: 'levelId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Play',
    message: { player: account.address, levelId: BigInt(levelId), nonce, deadline },
  })
  const { playId } = await post('/api/guest/play', { player: account.address, levelId, deadline: Number(deadline), signature })
  await post('/api/raid/join', { playId })
  const inputLog = humanLog(beatmap, seed)
  const packed = new Uint8Array(inputLog.length * 5)
  const view = new DataView(packed.buffer)
  inputLog.forEach((event, at) => (view.setInt32(at * 5, event.tMs), view.setUint8(at * 5 + 4, event.lane)))
  const playerSignature = await account.signTypedData({
    domain,
    types: { ScoreClaim: [{ name: 'playId', type: 'uint256' }, { name: 'levelId', type: 'uint256' }, { name: 'logHash', type: 'bytes32' }] },
    primaryType: 'ScoreClaim',
    message: { playId: BigInt(playId), levelId: BigInt(levelId), logHash: keccak256(packed) },
  })
  const ticket = await post('/api/scores', { playId, levelId, player: account.address, inputLog, playerSignature, auto: false, debug: false })
  await post('/api/guest/score', { playId: ticket.playId, score: ticket.score, deadline: ticket.deadline, signature: ticket.signature })
  return { player: account.address, score: ticket.score }
}

const raidOf = async (levelId) => (await fetch(`${WEB}/api/raid/${levelId}`)).json()

// ---- what each page plays, and when
const captureAudio = () => {
  const ids = new WeakMap()
  const buffers = new Map()
  const events = []
  let next = 1
  window.__demoAudio = { events, buffers }
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, duration) {
    const buffer = this.buffer
    if (buffer) {
      let id = ids.get(buffer)
      if (!id) {
        id = next++
        ids.set(buffer, id)
        buffers.set(id, buffer)
      }
      const context = this.context
      const event = { id, at: Date.now() + Math.max(0, when - context.currentTime) * 1000, offset: offset || 0, duration: duration ?? null, stopAt: null, rate: this.playbackRate.value }
      events.push(event)
      const stop = this.stop
      this.stop = function (stopWhen = 0) {
        if (event.stopAt === null) event.stopAt = Date.now() + Math.max(0, stopWhen - context.currentTime) * 1000
        return stop.call(this, stopWhen)
      }
    }
    return start.call(this, when, offset, duration)
  }
}

/** Every sound a page started, and each decoded sound as 16-bit WAV in raw/audio/. */
async function saveAudio(page, name) {
  const { events, list } = await page.evaluate(() => ({
    events: window.__demoAudio.events,
    list: [...window.__demoAudio.buffers.entries()].map(([id, buffer]) => ({ id, seconds: buffer.duration, rate: buffer.sampleRate, channels: buffer.numberOfChannels })),
  }))
  const sounds = []
  for (const sound of list) {
    const base64 = await page.evaluate((id) => {
      const buffer = window.__demoAudio.buffers.get(id)
      const channels = Math.min(2, buffer.numberOfChannels)
      const data = [...Array(channels)].map((_, c) => buffer.getChannelData(c))
      const pcm = new Int16Array(buffer.length * channels)
      for (let i = 0; i < buffer.length; i++) {
        for (let c = 0; c < channels; c++) pcm[i * channels + c] = Math.max(-32768, Math.min(32767, Math.round(data[c][i] * 32767)))
      }
      const bytes = new Uint8Array(pcm.buffer)
      let text = ''
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(text)
    }, sound.id)
    const pcm = Buffer.from(base64, 'base64')
    const channels = Math.min(2, sound.channels)
    const header = Buffer.alloc(44)
    header.write('RIFF', 0)
    header.writeUInt32LE(36 + pcm.length, 4)
    header.write('WAVEfmt ', 8)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(channels, 22)
    header.writeUInt32LE(sound.rate, 24)
    header.writeUInt32LE(sound.rate * channels * 2, 28)
    header.writeUInt16LE(channels * 2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36)
    header.writeUInt32LE(pcm.length, 40)
    const file = `audio/${name}-${sound.id}.wav`
    await writeFile(`${RAW}${file}`, Buffer.concat([header, pcm]))
    sounds.push({ ...sound, file })
  }
  return { events, sounds }
}

/**
 * Keeps every frame the browser draws for `page` as a JPEG in raw/<name>/, with the moment it
 * was drawn. Encoding waits until the run is over: a video encoder running beside the game
 * fell behind, held the frames in memory and slowed the whole machine.
 */
async function screencast(page, name, size) {
  const dir = `${RAW}${name}`
  await mkdir(dir, { recursive: true })
  const session = await page.context().newCDPSession(page)
  const frames = []
  const writes = []
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    const file = `${name}/${String(frames.length).padStart(6, '0')}.jpg`
    frames.push({ file, at: metadata.timestamp * 1000 })
    writes.push(writeFile(`${RAW}${file}`, Buffer.from(data, 'base64')))
  })
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 })
  return {
    frames,
    async stop() {
      await session.send('Page.stopScreencast').catch(() => {})
      await Promise.all(writes)
      await writeFile(`${RAW}${name}-frames.json`, JSON.stringify(frames))
      return frames.length
    },
  }
}

/**
 * Plays like a good player: each note pressed through the game's own press handler when the
 * song reaches it, at the note's time with a person's spread (about ±15 ms). Three notes are
 * let go by: one early, to show what a miss looks like, and two that end runs long enough for
 * the combo lights (20 in a row) and FEVER! (50 in a row), once in each half of the song.
 * Not AUTO PLAY: the run is an input log the server replays and scores like any other, so it
 * counts and goes on chain. The press hook is the one the e2e use, so a busy browser does not
 * make the bot late. Returns the number of presses and the song times at which FEVER! starts.
 */
function startBot(page) {
  return page.evaluate(() => {
    let seed = 99
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const notes = window.__beatmintNotes()
    const misses = new Set([9, Math.round(notes.length * 0.51), Math.round(notes.length * 0.86)])
    const fever = []
    let streak = 0
    const plan = notes
      .filter((note, index) => {
        if (misses.has(index)) return (streak = 0), false
        if (++streak === 50) fever.push(note.tMs)
        return true
      })
      .map((note) => ({ tMs: note.tMs + Math.round((random() + random() + random() - 1.5) * 16), lane: note.lane }))
      .sort((a, b) => a.tMs - b.tMs)
    let next = 0
    const timer = setInterval(() => {
      const songNow = window.__beatmintSongNow
      if (!songNow || next >= plan.length) return clearInterval(timer)
      const now = songNow()
      while (next < plan.length && plan[next].tMs <= now + 4) {
        const press = plan[next++]
        window.__beatmintPress(press.lane, press.tMs)
      }
    }, 4)
    return { presses: plan.length, fever }
  })
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []
let failed = null
const timeline = { prompt: PROMPT, realAi: REAL_AI, marks, pages: {} }
const casts = {}
let host
let phone
try {
  // ---- the projector
  const hostContext = await browser.newContext({ viewport: HOST, deviceScaleFactor: 1 })
  await hostContext.addInitScript(captureAudio)
  await hostContext.addInitScript((code) => {
    try {
      sessionStorage.setItem('beatmint.hostPasscode', code)
    } catch {
      // about:blank has no storage
    }
  }, PASSCODE)
  host = await hostContext.newPage()
  host.on('pageerror', (error) => pageErrors.push(`host: ${error}`))
  timeline.pages.host = { size: HOST }
  casts.host = await screencast(host, 'host', HOST)
  await host.goto(WEB, { waitUntil: 'networkidle' })
  await host.evaluate(() => document.fonts.ready)
  await host.waitForTimeout(1500)
  mark('home')
  await host.waitForTimeout(4500)

  await host.goto(`${WEB}/#/host`)
  const forge = host.locator('[data-testid=host-forge]')
  await forge.waitFor({ timeout: 30_000 })
  await forge.scrollIntoViewIfNeeded()
  await host.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  mark('host')
  await host.waitForTimeout(1200)
  await host.waitForFunction(() => !!document.querySelector('[data-testid=host-prompt]'), null, { timeout: 15_000 })
  mark('typing')
  await host.locator('[data-testid=host-prompt]').pressSequentially(PROMPT, { delay: 85 })
  await host.waitForFunction(() => !document.querySelector('[data-testid=host-forge-go]')?.disabled, null, { timeout: 15_000 })
  await host.waitForTimeout(600)
  await host.locator('[data-testid=host-forge-go]').click()
  mark('forge')
  await host.locator('[data-testid=host-forge-status]').waitFor({ timeout: 15_000 })
  await host.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  for (const stage of ['composing', 'analysing', 'uploading', 'minting']) {
    await host.waitForFunction((stage) => document.querySelector('[data-testid=host-forge]')?.dataset.stage === stage || /#\/host\/\d+$/.test(location.hash), stage, { timeout: 300_000 })
    mark(`stage-${stage}`)
  }
  await host.waitForURL(/#\/host\/\d+$/, { timeout: 300_000 })
  const levelId = Number(/#\/host\/(\d+)$/.exec(host.url())[1])
  timeline.levelId = levelId
  await host.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await host.locator('[data-testid=host-raid]').waitFor({ timeout: 30_000 })
  await host.locator('.host .qr path').waitFor({ timeout: 30_000 })
  mark('ready', { levelId })
  // The room hears the boss and the announcer.
  await host.locator('[data-testid=host-sound]').click()
  await host.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await host.waitForTimeout(5000)

  const hash = await client.readContract({ ...levels, functionName: 'beatmapHashOf', args: [BigInt(levelId)] })
  const beatmap = await (await fetch(`${WEB}/api/levels/${hash}/beatmap.json`)).json()
  timeline.level = { hash, notes: beatmap.notes.length, difficulty: beatmap.difficulty }
  const first = await raidOf(levelId)
  timeline.forms = [first.boss?.name, ...(first.boss?.forms ?? []).map((form) => form.name)]
  timeline.hitPoints = [first.maxHp]

  // ---- a phone scans the QR code
  const phoneContext = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
  await phoneContext.addInitScript(captureAudio)
  await phoneContext.addInitScript(() => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: true, voice: true })))
  phone = await phoneContext.newPage()
  phone.on('pageerror', (error) => pageErrors.push(`phone: ${error}`))
  // Drawn at twice the size it is shown at in the corner of the video.
  timeline.pages.phone = { size: PHONE_FRAME }
  casts.phone = await screencast(phone, 'phone', PHONE_FRAME)
  await phone.goto(`${WEB}/#/level/${levelId}`)
  await phone.locator('.guest-tag').waitFor({ timeout: 30_000 })
  await phone.locator('[data-testid=calibrate-link]').waitFor({ timeout: 30_000 })
  mark('phone-join')
  await phone.waitForTimeout(3500)
  await phone.locator('button', { hasText: 'PAY TO PLAY' }).tap()
  mark('phone-pay')
  await phone.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && typeof window.__beatmintNotes === 'function', null, { timeout: 60_000 })
  mark('phone-countdown')
  await phone.waitForFunction(() => window.__beatmintSongNow() > -2500, null, { timeout: 30_000 })
  const { presses, fever } = await startBot(phone)
  const songAt = await phone.evaluate(() => Date.now() - window.__beatmintSongNow())
  mark('phone-song', { songAt, presses, fever })

  // Two more guests finish while the phone plays: the room fights together.
  const songMs = beatmap.notes.at(-1).tMs
  const guests = []
  for (const [index, share] of [0.25, 0.55].entries()) {
    const wait = songAt + songMs * share - Date.now()
    if (wait > 0) await host.waitForTimeout(wait)
    guests.push(await guestPlays(levelId, beatmap, 1000 + index * 7919))
    mark('guest', { form: 1, score: guests.at(-1).score })
  }

  await phone.waitForFunction(() => !!document.querySelector('.result .submit'), null, { timeout: 180_000 })
  const result = await phone.evaluate(() => JSON.parse(JSON.stringify(window.__beatmintResult ?? null)))
  timeline.phoneResult = result && { summary: result.summary, auto: result.auto }
  mark('phone-result', { score: result?.summary.score })
  // The grade first, then down to where the score goes up by itself.
  await phone.waitForTimeout(2500)
  await phone.evaluate(() => document.querySelector('[data-testid=auto-submit]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
  await phone.waitForTimeout(800)
  mark('phone-scrolled')
  await phone.locator('[data-testid=auto-submit][data-state=sent]').waitFor({ timeout: 60_000 })
  mark('phone-sent')
  await phone.waitForTimeout(3000)

  // The boss falls, by the phone's run or by one more guest.
  let raid = await raidOf(levelId)
  let extra = 0
  while (!raid.defeated) {
    guests.push(await guestPlays(levelId, beatmap, 5000 + extra++ * 104729))
    mark('guest', { form: 1, score: guests.at(-1).score })
    raid = await raidOf(levelId)
  }
  await host.waitForFunction(() => !!document.querySelector('.host-raid-down'), null, { timeout: 15_000 })
  mark('ko-1')
  await host.waitForTimeout(5000)

  /** A minute on, the host closes the round from the projector and the next form comes in. */
  async function nextForm(round, tier) {
    await rpc('evm_increaseTime', [61])
    await rpc('evm_mine')
    mark('a-minute-later', { round })
    const button = host.locator('[data-testid=host-close-round]')
    await host.waitForFunction(() => {
      const button = document.querySelector('[data-testid=host-close-round]')
      return button && !button.disabled
    }, null, { timeout: 30_000 })
    await host.evaluate(() => document.querySelector('[data-testid=host-close-round]')?.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await host.waitForTimeout(1200)
    mark('close', { round })
    await button.click()
    await host.waitForFunction((round) => Number(document.querySelector('[data-testid=host-raid]')?.dataset.round) === round, round, { timeout: 60_000 })
    await host.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }))
    await host.locator('[data-testid=host-raid-say][data-line=opening]').waitFor({ timeout: 15_000 })
    const raid = await raidOf(levelId)
    timeline.hitPoints.push(raid.maxHp)
    mark(`form-${tier}`, { round, maxHp: raid.maxHp, boss: raid.boss?.forms?.[tier - 2]?.name })
    await host.waitForTimeout(6000)
  }

  /** Guests one after another until this form is down. */
  async function bringDown(tier) {
    let raid = await raidOf(levelId)
    let n = 0
    while (!raid.defeated) {
      guests.push(await guestPlays(levelId, beatmap, 20_000 + tier * 1000 + n++ * 7919))
      mark('guest', { form: tier, score: guests.at(-1).score })
      raid = await raidOf(levelId)
      await host.waitForTimeout(900)
    }
    mark(`ko-${tier}`)
    return raid
  }

  // By now the later forms' voices are made too.
  await keepSongs()
  await nextForm(1, 2)
  await bringDown(2)
  await host.waitForTimeout(4000)
  await nextForm(2, 3)
  const last = await bringDown(3)
  timeline.rush = last.rush
  await host.locator('[data-testid=host-rush-done]').waitFor({ timeout: 15_000 })
  mark('all-defeated')
  await host.waitForFunction(() => !document.querySelector('[data-testid=host-rush-done]'), null, { timeout: 20_000 })
  mark('all-defeated-gone')
  await host.waitForTimeout(1500)
  mark('end')
  timeline.guests = guests.length

  timeline.pages.host.frames = await casts.host.stop()
  timeline.pages.phone.frames = await casts.phone.stop()
  timeline.pages.host.audio = await saveAudio(host, 'host')
  timeline.pages.phone.audio = await saveAudio(phone, 'phone')
} catch (error) {
  failed = error
  const text = await host?.evaluate(() => document.body.innerText.replace(/\s*\n\s*/g, ' | ').slice(0, 500)).catch(() => '(page gone)')
  console.error(`\nRECORDING FAILED after "${marks.at(-1)?.name ?? 'start'}": ${error.message.split('\n')[0]}\nhost: ${text}`)
} finally {
  for (const context of browser.contexts()) await context.close()
  await browser.close()
}

await keepSongs()
timeline.pageErrors = pageErrors
await writeFile(`${RAW}timeline.json`, JSON.stringify(timeline, null, 2))
if (failed) process.exit(1)
console.log(`\nRAW DEMO RECORDED: ${marks.length} marks, ${((Date.now() - startedAt) / 1000).toFixed(0)} s · ${RAW}`)
