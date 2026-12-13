// 15 seconds of the second round of effects, for people to watch:
//   target/demo-video/juice2.mp4   1280x720, 30 fps, H.264 + AAC, the game's own sound
//   docs/qa/juice2/*.png           stills at desktop and phone size
// A bot plays the demo on a local chain (MOCK_AI, boss mode) with "ลูกเล่น: เต็ม": the combo
// lights from 20, FEVER! from 50, a miss (red edges, the lane going dark, Minty flinching), the
// boss falling and Minty cheering; then the "ลูกเล่น" button is pressed and the run goes on with
// "น้อย". The clip is three pieces of that one run: 8 s around the fever and the miss, 3 s around
// the boss's fall, 4 s from the press of the button.
// Each page is kept as the frames the browser drew, each with its moment (CDP screencast), and
// every sound it started (the song and the effects, as it decoded them), so picture and sound
// line up without guessing. Calls no service. Development build (test hooks):
//   BOSS_MODE=1 just record-juice2
import { spawnSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const ROOT = new URL('../../', import.meta.url).pathname
const OUT = `${ROOT}target/demo-video/`
const WORK = `${OUT}juice2-work/`
const STILLS = `${ROOT}docs/qa/juice2/`
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const RATE = 48_000
const FPS = 30

await rm(WORK, { recursive: true, force: true })
await mkdir(`${WORK}desktop`, { recursive: true })
await mkdir(`${WORK}phone`, { recursive: true })
await mkdir(STILLS, { recursive: true })

function run(command, args) {
  const result = spawnSync(command, args, { maxBuffer: 1 << 30 })
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr?.toString().slice(-800)}`)
  return result
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

// What a page plays, and when (as record-rush-demo.mjs does).
const captureAudio = () => {
  const ids = new WeakMap()
  const buffers = new Map()
  const events = []
  let next = 1
  window.__clipAudio = { events, buffers }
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
      const event = { id, at: Date.now() + Math.max(0, when - context.currentTime) * 1000, offset: offset || 0, duration: duration ?? null, stopAt: null }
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

/** Every sound the page started, each decoded one as interleaved stereo at RATE. */
async function savedAudio(page) {
  const { events, list } = await page.evaluate(() => ({
    events: window.__clipAudio.events,
    list: [...window.__clipAudio.buffers.entries()].map(([id, buffer]) => ({ id, seconds: buffer.duration, rate: buffer.sampleRate })),
  }))
  const sounds = new Map()
  for (const sound of list) {
    const base64 = await page.evaluate((id) => {
      const buffer = window.__clipAudio.buffers.get(id)
      const left = buffer.getChannelData(0)
      const right = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1))
      const pcm = new Float32Array(buffer.length * 2)
      for (let i = 0; i < buffer.length; i++) {
        pcm[i * 2] = left[i]
        pcm[i * 2 + 1] = right[i]
      }
      const bytes = new Uint8Array(pcm.buffer)
      let text = ''
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(text)
    }, sound.id)
    const raw = `${WORK}sound-${sound.id}.f32`
    await writeFile(raw, Buffer.from(base64, 'base64'))
    // To RATE whatever the page's context ran at.
    const out = run(FFMPEG, ['-hide_banner', '-v', 'error', '-f', 'f32le', '-ar', String(sound.rate), '-ac', '2', '-i', raw, '-f', 'f32le', '-ar', String(RATE), '-ac', '2', '-']).stdout
    sounds.set(sound.id, { ...sound, pcm: new Float32Array(out.buffer, out.byteOffset, out.length / 4) })
  }
  return { events, sounds }
}

/** A page in the play screen, recorded frame by frame from now on. */
async function recordedPage(options, dir, settings, format) {
  const context = await browser.newContext(options)
  await context.addInitScript((saved) => {
    if (!sessionStorage.getItem('clip-seeded')) {
      localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: true, ...saved }))
      sessionStorage.setItem('clip-seeded', '1')
    }
  }, settings)
  await context.addInitScript(captureAudio)
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  await page.goto(WEB, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.btn-now').click()
  await page.waitForFunction(() => typeof window.__beatmintPress === 'function', null, { timeout: 60_000 })
  const session = await context.newCDPSession(page)
  const frames = []
  const writes = []
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    const file = `${dir}/${String(frames.length).padStart(5, '0')}.${format}`
    frames.push({ file, at: metadata.timestamp * 1000 })
    writes.push(writeFile(file, Buffer.from(data, 'base64')))
  })
  const { width, height } = options.viewport
  const scale = options.deviceScaleFactor ?? 1
  await session.send('Page.startScreencast', { format, quality: 92, maxWidth: width * scale, maxHeight: height * scale, everyNthFrame: 1 })
  // The bot hits every note on time but the 56th; the effects' state is logged every frame.
  await page.evaluate(() => {
    const notes = window.__beatmintNotes()
    const plan = notes.map((note, index) => ({ at: note.tMs + ((index * 7) % 11) - 5, lane: note.lane, index })).filter((press) => press.index !== 55)
    let next = 0
    const timer = setInterval(() => {
      const now = window.__beatmintSongNow
      if (!now) return clearInterval(timer)
      while (next < plan.length && plan[next].at - 60 <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
    window.__clipLog = []
    const tick = () => {
      const song = window.__beatmintSongNow?.()
      if (song === undefined) return
      const state = window.__beatmintJuice()
      window.__clipLog.push({ t: Date.now(), song, combo: state.combo, effects: state.effects, fever: state.flair.fever, pose: state.flair.minty.pose, missRed: state.flair.missRed, beat: state.flair.beat })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  return {
    context,
    page,
    frames,
    log: () => page.evaluate(() => window.__clipLog),
    async stop() {
      await session.send('Page.stopScreencast').catch(() => {})
      await Promise.all(writes)
    },
  }
}

/** Plays until the boss falls (or the song is far in), then presses "ลูกเล่น" and plays on a while. */
async function playThrough(recording) {
  const { page } = recording
  await page.waitForFunction(() => window.__beatmintJuice().flair.minty.pose === 'cheer' || window.__beatmintSongNow() > 25_000, null, { timeout: 90_000, polling: 'raf' })
  await page.waitForTimeout(2200)
  const toggleAt = Date.now()
  await page.locator('[data-testid=fx-toggle]').click()
  await page.waitForTimeout(4200)
  return toggleAt
}

/** The moments to show, on the page's clock (Date.now()), from its log. */
function moments(log, toggleAt) {
  const first = (test) => log.find(test)?.t ?? null
  const feverAt = first((entry) => entry.fever)
  const missAt = first((entry) => entry.missRed > 0.3)
  const cheerAt = first((entry) => entry.pose === 'cheer')
  const glowAt = first((entry) => entry.combo >= 30 && entry.beat > 0.5) ?? first((entry) => entry.combo >= 30)
  const jumpAt = first((entry) => entry.pose === 'jump' && entry.song > 1500)
  return { feverAt, missAt, cheerAt, glowAt, jumpAt, toggleAt }
}

/** The frame on screen `afterMs` after `at`: a frame shows what was drawn a moment before it was sent. */
function frameAt(frames, at, afterMs = 40) {
  let chosen = frames[0]
  for (const frame of frames) {
    if (frame.at <= at + afterMs) chosen = frame
    else break
  }
  return chosen
}

/** The first frame sent `afterMs` or more after `at`: what the page drew by then, never before. */
function frameAfter(frames, at, afterMs) {
  return frames.find((frame) => frame.at >= at + afterMs) ?? frames.at(-1)
}

async function still(frames, at, name, afterMs = 30) {
  if (at === null) return console.log(`  (no moment for ${name})`)
  run(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-i', frameAfter(frames, at, afterMs).file, `${STILLS}${name}.png`])
  console.log(`  docs/qa/juice2/${name}.png`)
}

try {
  // ---- desktop: the clip, and its stills
  console.log('recording 1280x720 (เต็ม, then น้อย)')
  const desktop = await recordedPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 }, `${WORK}desktop`, { effects: 'full' }, 'jpeg')
  const toggleAt = await playThrough(desktop)
  await desktop.stop()
  const desktopLog = await desktop.log()
  const audio = await savedAudio(desktop.page)
  await desktop.context.close()
  const at = moments(desktopLog, toggleAt)
  console.log(`  ${desktop.frames.length} frames; moments ${JSON.stringify(Object.fromEntries(Object.entries(at).map(([k, v]) => [k, v && v - desktopLog[0].t])))}`)
  if (at.feverAt === null || at.missAt === null) throw new Error('the run had no fever or no miss')

  const pieces = [
    { from: at.feverAt - 3000, to: at.feverAt + 5000 },
    // Ends before the button is pressed, whenever the boss fell.
    at.cheerAt !== null ? { from: at.cheerAt - 1000, to: Math.min(at.cheerAt + 2000, toggleAt - 700) } : { from: at.missAt + 3000, to: at.missAt + 6000 },
    { from: toggleAt - 600, to: toggleAt + 3400 },
  ]
  // Pictures: the frame on screen at each 1/30 s of each piece.
  const list = []
  for (const piece of pieces) {
    for (let k = 0; k < Math.round(((piece.to - piece.from) / 1000) * FPS); k++) {
      list.push(`file '${frameAt(desktop.frames, piece.from + (k * 1000) / FPS, 0).file}'`, `duration ${(1 / FPS).toFixed(6)}`)
    }
  }
  list.push(list.at(-2))
  await writeFile(`${WORK}frames.txt`, list.join('\n') + '\n')

  // Sound: everything the page started, put back where it started, then the same pieces.
  const origin = Math.min(...pieces.map((piece) => piece.from)) - 1000
  const length = Math.ceil(((Math.max(...pieces.map((piece) => piece.to)) - origin) / 1000 + 1) * RATE)
  const mix = new Float32Array(length * 2)
  for (const event of audio.events) {
    const sound = audio.sounds.get(event.id)
    if (!sound) continue
    // The song is the one long sound; everything else is an effect, mixed under it.
    const gain = sound.seconds > 20 ? 0.8 : 0.5
    const start = Math.round(((event.at - origin) / 1000) * RATE)
    const from = Math.round(event.offset * RATE)
    let frames = sound.pcm.length / 2 - from
    if (event.duration !== null) frames = Math.min(frames, Math.round(event.duration * RATE))
    if (event.stopAt !== null) frames = Math.min(frames, Math.max(0, Math.round(((event.stopAt - origin) / 1000) * RATE) - start))
    for (let i = 0; i < frames; i++) {
      const to = start + i
      if (to < 0 || to >= length) continue
      mix[to * 2] += sound.pcm[(from + i) * 2] * gain
      mix[to * 2 + 1] += sound.pcm[(from + i) * 2 + 1] * gain
    }
  }
  const cut = []
  for (const piece of pieces) {
    const a = Math.round(((piece.from - origin) / 1000) * RATE)
    const n = Math.round(((piece.to - piece.from) / 1000) * RATE)
    const fade = Math.round(0.02 * RATE)
    for (let i = 0; i < n; i++) {
      const edge = Math.min(1, i / fade, (n - 1 - i) / fade)
      for (const c of [0, 1]) cut.push(Math.tanh((mix[(a + i) * 2 + c] ?? 0) * 1.1) * edge)
    }
  }
  const pcm = Buffer.alloc(cut.length * 2)
  cut.forEach((sample, i) => pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), i * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  await writeFile(`${WORK}sound.wav`, Buffer.concat([header, pcm]))
  console.log(`  ${audio.events.length} sounds started, ${audio.sounds.size} different`)

  run(FFMPEG, ['-hide_banner', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', `${WORK}frames.txt`, '-i', `${WORK}sound.wav`, '-vf', 'scale=1280:720:flags=lanczos,format=yuv420p', '-r', String(FPS), '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', `${OUT}juice2.mp4`])
  const probe = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', `${OUT}juice2.mp4`]).stdout.toString().trim()
  console.log(`  target/demo-video/juice2.mp4: ${Number(probe).toFixed(2)} s`)

  console.log('stills (1280x720)')
  await still(desktop.frames, at.glowAt, 'desktop-combo-glow')
  await still(desktop.frames, at.feverAt, 'desktop-fever', 700)
  await still(desktop.frames, at.missAt, 'desktop-miss', 120)
  await still(desktop.frames, at.cheerAt, 'desktop-boss-down-minty-cheers', 500)
  await still(desktop.frames, toggleAt, 'desktop-lite', 1800)

  // ---- phone: stills only
  console.log('recording 390x844 for stills')
  const phone = await recordedPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }, `${WORK}phone`, { effects: 'full' }, 'png')
  const phoneToggle = await playThrough(phone)
  await phone.stop()
  const phoneAt = moments(await phone.log(), phoneToggle)
  await phone.context.close()
  await still(phone.frames, phoneAt.jumpAt, 'phone-hit-minty-jumps', 60)
  await still(phone.frames, phoneAt.glowAt, 'phone-combo-glow')
  await still(phone.frames, phoneAt.feverAt, 'phone-fever', 700)
  await still(phone.frames, phoneAt.missAt, 'phone-miss', 120)
  await still(phone.frames, phoneAt.cheerAt, 'phone-boss-down-minty-cheers', 500)
  await still(phone.frames, phoneToggle, 'phone-lite', 1800)

  if (pageErrors.length) throw new Error(`page errors: ${pageErrors.join(' | ')}`)
  console.log('done: target/demo-video/juice2.mp4 and docs/qa/juice2/')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await browser.close()
}
