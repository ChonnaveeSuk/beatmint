// Before and after the second round of effects ("juice 2"), against the same server:
//   E2E_WEB_URL       this build (after)
//   E2E_BASELINE_URL  the build just before it (before), e.g. de56e0e in a worktree
//   E2E_MAIN_URL      main, in a worktree
// Measures, at 390x844 @2x with touch and the CPU slowed four times (Chrome's throttling):
//   the frame rate over a whole run of the demo by a bot that reaches 50 in a row twice and
//   misses twice, so every effect is drawn: before, after with "เต็ม", after with "น้อย",
//   alternating, ROUNDS times each;
//   where a frame's time goes, from a Chrome trace of 4 s in the middle of the run: headless
//   Chrome draws WebGL in software (SwiftShader, here with the game's 4x MSAA) in its GPU
//   process and waits for it on every frame (GLES2::ReadPixels), so the GPU process's time
//   per frame is what sets the frame rate there, more steadily than the frame rate itself;
//   the time inside the game's handler from a real input to the start of its sound (keys at
//   1280x720 and taps at 390x844, both with and without the slowdown), before and after.
// And checks that the result of the same run (score, accuracy, max combo, rank, the boss's
// outcome and damage, the whole input log) is the same on main and on this build with either
// setting. Writes docs/qa/juice2/compare.json. How to set the worktrees up beside the stack of
// `just _with-stack`: docs/qa/juice2/README.md.
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const AFTER = process.env.E2E_WEB_URL ?? 'http://localhost:5183'
const BEFORE = process.env.E2E_BASELINE_URL
const MAIN = process.env.E2E_MAIN_URL
const ROUNDS = Number(process.env.ROUNDS ?? 3)
if (!BEFORE || !MAIN) throw new Error('set E2E_BASELINE_URL (the build before) and E2E_MAIN_URL (main)')
const DIR = new URL('../../docs/qa/juice2/', import.meta.url).pathname
await mkdir(DIR, { recursive: true })

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
const DESKTOP = { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 }
const KEYS = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })

function stats(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(2))
  return { count: sorted.length, meanMs: Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)), p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) }
}

async function open(url, options, settings = {}) {
  const context = await browser.newContext(options)
  await context.addInitScript((saved) => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: true, ...saved })), settings)
  const page = await context.newPage()
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.btn-now').click()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && typeof window.__beatmintPress === 'function', null, { timeout: 60_000 })
  return { context, page }
}

/**
 * The frame-rate bot: every note on time but two (the 56th and the 111th), so the combo
 * passes 20 and 50 twice and two misses are drawn. Presses are handed over `leadMs` ahead.
 */
function frameBot(page, leadMs) {
  return page.evaluate((leadMs) => {
    const notes = window.__beatmintNotes()
    const plan = notes.map((note, index) => ({ at: note.tMs + ((index * 7) % 11) - 5, lane: note.lane, index })).filter((press) => press.index !== 55 && press.index !== 110)
    let next = 0
    const timer = setInterval(() => {
      const now = window.__beatmintSongNow
      if (!now || !window.__beatmintPress) return clearInterval(timer)
      while (next < plan.length && plan[next].at - leadMs <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
    return { presses: plan.length, durationMs: notes.at(-1).tMs }
  }, leadMs)
}

/** The result bot of juice-compare.mjs: ±25 ms, every 11th note missed, a stray tap after every 23rd. */
function resultBot(page) {
  return page.evaluate(() => {
    const notes = window.__beatmintNotes()
    let seed = 7
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const plan = []
    notes.forEach((note, index) => {
      const spread = Math.round((random() + random() + random() - 1.5) * 30)
      if (index % 11 !== 10) plan.push({ at: note.tMs + spread, lane: note.lane })
      if (index % 23 === 22) plan.push({ at: note.tMs + 400, lane: (note.lane + 2) % 4 })
    })
    plan.sort((a, b) => a.at - b.at)
    let next = 0
    const timer = setInterval(() => {
      const now = window.__beatmintSongNow
      if (!now || !window.__beatmintPress) return clearInterval(timer)
      while (next < plan.length && plan[next].at - 400 <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
    return plan.length
  })
}

/** Frame rate over the whole song at phone size, the CPU slowed four times. */
async function frameRun(url, settings) {
  const { context, page } = await open(url, PHONE, settings)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const { durationMs } = await frameBot(page, 80)
  const measured = await page.evaluate(
    (endMs) =>
      new Promise((resolve) => {
        const gaps = []
        let last = 0
        // How long the fever lasted, looked at 5 times a second, outside the frames measured.
        let fever = 0
        const watch = setInterval(() => window.__beatmintJuice?.().flair?.fever && fever++, 200)
        window.__beatmintFrameCost?.(true)
        const tick = (time) => {
          const song = window.__beatmintSongNow?.()
          if (song === undefined) return resolve(null)
          if (song >= 0 && last) gaps.push(time - last)
          last = time
          if (song < endMs) return requestAnimationFrame(tick)
          clearInterval(watch)
          resolve({ gaps, feverSeconds: fever / 5, cost: window.__beatmintFrameCost?.(false) ?? [], summary: window.__beatmintJuice?.().summary ?? null })
        }
        requestAnimationFrame(tick)
      }),
    durationMs,
  )
  await context.close()
  const interval = stats(measured.gaps)
  return {
    fps: Number((1000 / interval.meanMs).toFixed(1)),
    frameInterval: interval,
    framesOver33Ms: measured.gaps.filter((gap) => gap > 33.4).length,
    framesOver50Ms: measured.gaps.filter((gap) => gap > 50).length,
    gameCodePerFrame: stats(measured.cost),
    feverSeconds: measured.feverSeconds,
    maxCombo: measured.summary?.maxCombo ?? null,
  }
}

/**
 * A Chrome trace of 4 s from 10 s into the song (the combo past 20, the fever coming): frames
 * drawn, the GPU process's WebGL time per frame, and the page's main thread time per frame
 * other than waiting for it.
 */
async function gpuRun(url, settings) {
  const { context, page } = await open(url, PHONE, settings)
  await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await frameBot(page, 80)
  await page.waitForFunction(() => window.__beatmintSongNow() > 10_000, null, { timeout: 60_000 })
  await browser.startTracing(page, { categories: ['devtools.timeline', 'toplevel', 'gpu'] })
  await page.waitForTimeout(4000)
  const events = JSON.parse((await browser.stopTracing()).toString()).traceEvents
  await context.close()
  const threads = new Map()
  for (const event of events) if (event.name === 'thread_name') threads.set(`${event.pid}:${event.tid}`, event.args.name)
  let frames = 0
  let gpu = 0
  let waiting = 0
  let main = 0
  for (const event of events) {
    if (event.ph !== 'X' || !event.dur) continue
    const thread = threads.get(`${event.pid}:${event.tid}`)
    if (thread === 'CrRendererMain' && event.name === 'GLES2::ReadPixels') {
      frames++
      waiting += event.dur / 1000
    }
    if (thread === 'CrRendererMain' && event.name === 'ThreadControllerImpl::RunTask') main += event.dur / 1000
    if (thread === 'CrGpuMain' && event.name === 'WebGL') gpu += event.dur / 1000
  }
  return { frames, gpuMsPerFrame: Number((gpu / frames).toFixed(1)), mainThreadMsPerFrameNotWaiting: Number(((main - waiting) / frames).toFixed(1)) }
}

/** The song time's start on this script's clock, from the quickest of several readings. */
async function songClock(page) {
  await page.waitForFunction(() => window.__beatmintSongNow() > -1500, null, { timeout: 10_000 })
  let best = { roundTrip: Infinity, start: 0 }
  for (let reading = 0; reading < 8; reading++) {
    const before = Date.now()
    const songAt = await page.evaluate(() => window.__beatmintSongNow())
    const after = Date.now()
    if (after - before < best.roundTrip) best = { roundTrip: after - before, start: (before + after) / 2 - songAt }
  }
  return best.start
}

/**
 * Real inputs on the first 15 seconds of notes: keys at desktop size or taps at phone size;
 * from the moment the game's handler has each one to the start of its sound.
 */
async function inputRun(url, kind, slow, settings) {
  const { context, page } = await open(url, kind === 'key' ? DESKTOP : PHONE, settings)
  if (slow) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const start = await songClock(page)
  const notes = await page.evaluate(() => window.__beatmintNotes())
  const chosen = notes.filter((note, index) => note.tMs > 600 && note.tMs < 15_000 && (index === 0 || note.tMs - notes[index - 1].tMs >= 120))
  const stage = await page.locator('.play-stage').boundingBox()
  const field = await page.evaluate(() => {
    const canvas = document.querySelector('.play-stage canvas').getBoundingClientRect()
    return { left: canvas.left, width: canvas.width }
  })
  // A phone's playfield: four lanes of up to 120 px in 92 % of its width, centred (stage.ts).
  const laneWidth = Math.min(120, Math.floor((field.width * 0.92) / 4))
  const lane = (n) => field.left + (field.width - laneWidth * 4) / 2 + laneWidth * (n + 0.5)
  const send = (note) => (kind === 'key' ? page.keyboard.press(KEYS[note.lane]) : page.touchscreen.tap(lane(note.lane), stage.y + stage.height - 60))
  await Promise.all(chosen.map((note) => new Promise((resolve) => setTimeout(() => send(note).then(resolve, resolve), Math.max(0, start + note.tMs - (kind === 'key' ? 0 : 50) - Date.now())))))
  await page.waitForTimeout(300)
  const latency = await page.evaluate(() => window.__beatmintJuice?.().sfxLatency ?? [])
  await context.close()
  return { inputs: chosen.length, hits: latency.length, handlerToSound: stats(latency.map((entry) => entry.inHandler)), eventToSound: stats(latency.map((entry) => entry.fromEvent)) }
}

/** A whole run with presses handed over 400 ms ahead: the result depends on the input alone. */
async function resultRun(url, settings) {
  const { context, page } = await open(url, PHONE, settings)
  const presses = await resultBot(page)
  await page.waitForFunction((count) => window.__beatmintInput?.().log.length === count, presses, { timeout: 90_000 })
  const log = await page.evaluate(() => window.__beatmintInput().log.map(({ tMs, lane }) => ({ tMs, lane })))
  await page.locator('.result .score').waitFor({ timeout: 90_000 })
  const shown = await page.evaluate(() => ({
    rank: document.querySelector('.result .rank')?.textContent.trim(),
    score: document.querySelector('.result .score')?.textContent.trim(),
    sub: document.querySelector('.result .sub')?.textContent.trim(),
    boss: document.querySelector('[data-testid=boss-outcome]')?.getAttribute('data-won') ?? null,
    // The boss's name comes from the level's hash, which covers the demo song's bytes and
    // differs from run to run whatever the build; the damage and hit points must match.
    bossDetail: (() => {
      const detail = document.querySelector('.boss-detail')
      return detail ? detail.textContent.replace(detail.querySelector('b')?.textContent ?? '', '').trim() : null
    })(),
  }))
  await context.close()
  return { shown, log }
}

const report = { measuredAt: new Date().toISOString(), browser: await browser.version(), cpuThrottling: 4, viewport: '390x844 @2x, touch', before: BEFORE, after: AFTER, main: MAIN, frames: [], input: {}, results: {} }
try {
  const builds = [
    ['before', BEFORE, {}],
    ['after เต็ม', AFTER, { effects: 'full' }],
    ['after น้อย', AFTER, { effects: 'lite' }],
  ]
  for (let round = 1; round <= ROUNDS; round++) {
    for (const [label, url, settings] of builds) {
      const run = await frameRun(url, settings)
      report.frames.push({ label, round, ...run })
      console.log(`${label} #${round}: ${run.fps} fps, frame p50 ${run.frameInterval.p50Ms} / p95 ${run.frameInterval.p95Ms} ms, ${run.framesOver50Ms} over 50 ms, game code p50 ${run.gameCodePerFrame?.p50Ms} / p95 ${run.gameCodePerFrame?.p95Ms} ms, max combo ${run.maxCombo}, fever ${run.feverSeconds} s`)
    }
  }
  report.gpu = []
  for (let round = 1; round <= ROUNDS; round++) {
    for (const [label, url, settings] of builds) {
      const run = await gpuRun(url, settings)
      report.gpu.push({ label, round, ...run })
      console.log(`${label} trace #${round}: ${run.frames} frames in 4 s, GPU process ${run.gpuMsPerFrame} ms per frame, main thread ${run.mainThreadMsPerFrameNotWaiting} ms per frame besides waiting for it`)
    }
  }
  report.fps = {}
  for (const [label] of builds) {
    const runs = report.frames.filter((run) => run.label === label)
    const mean = (pick) => Number((runs.reduce((sum, run) => sum + pick(run), 0) / runs.length).toFixed(2))
    const traces = report.gpu.filter((run) => run.label === label)
    const traced = (pick) => Number((traces.reduce((sum, run) => sum + pick(run), 0) / traces.length).toFixed(1))
    report.fps[label] = {
      fps: mean((run) => run.fps),
      frameP50Ms: mean((run) => run.frameInterval.p50Ms),
      gameCodeP50Ms: mean((run) => run.gameCodePerFrame?.p50Ms ?? 0),
      gameCodeP95Ms: mean((run) => run.gameCodePerFrame?.p95Ms ?? 0),
      gpuMsPerFrame: traced((run) => run.gpuMsPerFrame),
      mainThreadMsPerFrame: traced((run) => run.mainThreadMsPerFrameNotWaiting),
    }
  }
  console.log(`mean over ${ROUNDS} rounds: ${JSON.stringify(report.fps)}`)

  for (const [kind, slow] of [['key', false], ['key', true], ['touch', false], ['touch', true]]) {
    const name = `${kind}${slow ? ', CPU 4x' : ''}`
    report.input[name] = {}
    for (const [label, url, settings] of [builds[0], builds[1]]) {
      const run = await inputRun(url, kind, slow, settings)
      report.input[name][label] = run
      console.log(`${name}, ${label}: ${run.hits} of ${run.inputs} hit; handler -> sound p50 ${run.handlerToSound?.p50Ms} / p95 ${run.handlerToSound?.p95Ms} / max ${run.handlerToSound?.maxMs} ms`)
    }
  }

  for (const [label, url, settings] of [['main', MAIN, {}], ['after เต็ม', AFTER, { effects: 'full' }], ['after น้อย', AFTER, { effects: 'lite' }]]) {
    report.results[label] = await resultRun(url, settings)
    console.log(`result ${label}: ${JSON.stringify(report.results[label].shown)}, ${report.results[label].log.length} presses`)
  }
  const same = (a, b) => JSON.stringify(report.results[a]) === JSON.stringify(report.results[b])
  report.sameAsMain = same('main', 'after เต็ม') && same('main', 'after น้อย')
  console.log(`same score, accuracy, max combo, rank, boss outcome and damage, and input log as main, with either setting: ${report.sameAsMain}`)
  await writeFile(`${DIR}compare.json`, JSON.stringify(report, null, 2) + '\n')
  console.log('docs/qa/juice2/compare.json')
  if (!report.sameAsMain) process.exitCode = 1
} finally {
  await browser.close()
}
