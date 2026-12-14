// Before and after the effects ("juice"): the same bot plays the demo on two development
// builds of the game, this one (E2E_WEB_URL) and an earlier one (E2E_BASELINE_URL, e.g. main
// in a worktree), against the same server:
//   frame rate at phone size with the CPU slowed four times (Chrome's CPU throttling), twice
//   each, alternating, plus this build with the effects off (reduced motion, no sound effects);
//   the result of a run (score, accuracy, max combo, rank, the input log) on both builds;
//   how long a real key press waits before the page's key handler runs, on both builds.
// Writes docs/qa/juice/compare.json. Needs boss mode and the dev servers (test hooks):
//   BOSS_MODE=1 just _with-stack "E2E_BASELINE_URL=http://localhost:5193 node e2e/juice-compare.mjs"
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const AFTER = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const BEFORE = process.env.E2E_BASELINE_URL
if (!BEFORE) throw new Error('set E2E_BASELINE_URL to the earlier build')
const DIR = new URL('../../docs/qa/juice/', import.meta.url).pathname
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

async function open(url, options, { sfx = true, reducedMotion = 'no-preference' } = {}) {
  const context = await browser.newContext({ ...options, reducedMotion })
  await context.addInitScript((on) => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: on })), sfx)
  const page = await context.newPage()
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.btn-now').click()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && typeof window.__beatmintPress === 'function', null, { timeout: 60_000 })
  return { context, page }
}

/** The bot of juice.mjs: ±25 ms, every 11th note missed, a stray tap after every 23rd. */
function startBot(page, leadMs) {
  return page.evaluate((leadMs) => {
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
      while (next < plan.length && plan[next].at - leadMs <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
    return { presses: plan.length, durationMs: notes.at(-1).tMs }
  }, leadMs)
}

/** Frame rate over the whole song at phone size, the CPU slowed four times. */
async function frameRun(url, options = {}) {
  const { context, page } = await open(url, PHONE, options)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const { durationMs } = await startBot(page, 80)
  const measured = await page.evaluate(
    (endMs) =>
      new Promise((resolve) => {
        const gaps = []
        let last = 0
        window.__beatmintFrameCost?.(true)
        const tick = (time) => {
          const song = window.__beatmintSongNow?.()
          if (song === undefined) return resolve(null)
          if (song >= 0 && last) gaps.push(time - last)
          last = time
          if (song < endMs) return requestAnimationFrame(tick)
          resolve({ gaps, cost: window.__beatmintFrameCost?.(false) ?? [] })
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
  }
}

/** A whole run with presses handed over 400 ms ahead: the result depends on the input alone. */
async function resultRun(url) {
  const { context, page } = await open(url, PHONE)
  const { presses } = await startBot(page, 400)
  await page.waitForFunction((count) => window.__beatmintInput?.().log.length === count, presses, { timeout: 90_000 })
  const log = await page.evaluate(() => window.__beatmintInput().log.map(({ tMs, lane }) => ({ tMs, lane })))
  await page.locator('.result .score').waitFor({ timeout: 90_000 })
  const shown = await page.evaluate(() => ({
    rank: document.querySelector('.result .rank')?.textContent.trim(),
    score: document.querySelector('.result .score')?.textContent.trim(),
    sub: document.querySelector('.result .sub')?.textContent.trim(),
    boss: document.querySelector('[data-testid=boss-outcome]')?.getAttribute('data-won') ?? null,
    // The damage dealt and hit points; the boss's name comes from the level's hash, which
    // covers the demo song's bytes, and differs from run to run whatever the build.
    bossDetail: (() => {
      const detail = document.querySelector('.boss-detail')
      return detail ? detail.textContent.replace(detail.querySelector('b')?.textContent ?? '', '').trim() : null
    })(),
  }))
  await context.close()
  return { shown, log }
}

/** Real key presses on the first 15 seconds of notes: how long each waited for the handler. */
async function keyRun(url) {
  const { context, page } = await open(url, DESKTOP)
  await page.waitForFunction(() => window.__beatmintSongNow() > -1500, null, { timeout: 10_000 })
  let best = { roundTrip: Infinity, start: 0 }
  for (let reading = 0; reading < 8; reading++) {
    const before = Date.now()
    const songAt = await page.evaluate(() => window.__beatmintSongNow())
    const after = Date.now()
    if (after - before < best.roundTrip) best = { roundTrip: after - before, start: (before + after) / 2 - songAt }
  }
  const notes = await page.evaluate(() => window.__beatmintNotes())
  const chosen = notes.filter((note, index) => note.tMs > 600 && note.tMs < 15_000 && (index === 0 || note.tMs - notes[index - 1].tMs >= 120))
  await Promise.all(chosen.map((note) => new Promise((resolve) => setTimeout(() => page.keyboard.press(KEYS[note.lane]).then(resolve, resolve), Math.max(0, best.start + note.tMs - Date.now())))))
  await page.waitForTimeout(300)
  const { delays } = await page.evaluate(() => window.__beatmintInput())
  const sound = await page.evaluate(() => window.__beatmintJuice?.().sfxLatency ?? null)
  await context.close()
  return {
    keys: chosen.length,
    eventToHandler: stats(delays.key),
    eventToSoundStart: sound && stats(sound.map((entry) => entry.fromEvent)),
    handlerToSoundStart: sound && stats(sound.map((entry) => entry.inHandler)),
  }
}

const report = { measuredAt: new Date().toISOString(), browser: await browser.version(), cpuThrottling: 4, viewport: '390x844 @2x, touch', before: BEFORE, after: AFTER, frames: [], results: {}, keys: {} }
try {
  for (const round of [1, 2]) {
    for (const [label, url] of [['before', BEFORE], ['after', AFTER]]) {
      const run = await frameRun(url)
      report.frames.push({ label, round, ...run })
      console.log(`${label} #${round}: ${run.fps} fps, frame p95 ${run.frameInterval.p95Ms} ms, ${run.framesOver33Ms} frames over 33 ms, game code p95 ${run.gameCodePerFrame?.p95Ms} ms`)
    }
  }
  const quiet = await frameRun(AFTER, { sfx: false, reducedMotion: 'reduce' })
  report.frames.push({ label: 'after, effects off', round: 1, ...quiet })
  console.log(`after with effects off: ${quiet.fps} fps, frame p95 ${quiet.frameInterval.p95Ms} ms, ${quiet.framesOver33Ms} frames over 33 ms`)

  for (const [label, url] of [['before', BEFORE], ['after', AFTER]]) report.results[label] = await resultRun(url)
  const same = JSON.stringify(report.results.before) === JSON.stringify(report.results.after)
  report.results.same = same
  console.log(`result before: ${JSON.stringify(report.results.before.shown)}`)
  console.log(`result after:  ${JSON.stringify(report.results.after.shown)}`)
  console.log(`same score, accuracy, max combo, rank, boss outcome and damage, and input log (${report.results.after.log.length} presses): ${same}`)

  for (const [label, url] of [['before', BEFORE], ['after', AFTER]]) {
    report.keys[label] = await keyRun(url)
    console.log(`${label}: key event -> handler p50 ${report.keys[label].eventToHandler.p50Ms} ms, p95 ${report.keys[label].eventToHandler.p95Ms} ms${report.keys[label].handlerToSoundStart ? `; handler -> sound p95 ${report.keys[label].handlerToSoundStart.p95Ms} ms` : ''}`)
  }
  for (const label of ['before', 'after']) {
    const runs = report.frames.filter((run) => run.label === label)
    report[`${label}Fps`] = Number((runs.reduce((sum, run) => sum + run.fps, 0) / runs.length).toFixed(1))
  }
  await writeFile(`${DIR}compare.json`, JSON.stringify(report, null, 2) + '\n')
  console.log(`mean fps with the CPU 4x slower: before ${report.beforeFps}, after ${report.afterFps}; docs/qa/juice/compare.json`)
  if (!same) process.exitCode = 1
} finally {
  await browser.close()
}
