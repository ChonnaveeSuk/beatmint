// What a hit or a miss looks and sounds like ("juice"), in a headless browser:
//   the result of a run (score, every count, the input log, each hit, the boss's outcome)
//   is the same to the last field with the effects on and with them off (sound effects off
//   and reduced motion): they are display only;
//   the time from a real key press's event to the start of its sound;
//   sparks on hits, fewer with reduced motion, never more than the pool holds;
//   the sound effects button mutes and unmutes in the middle of a run without restarting
//   it, and is remembered;
//   screenshots and a short video of the sparks, the boss flinching and the boss bursting
//   into pixels go to docs/qa/juice/.
// The test hooks are in development builds only: `just e2e juice.mjs`, or `just e2e-boss`
// for the boss (BOSS_MODE=1).
import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const DIR = new URL('../../docs/qa/juice/', import.meta.url).pathname
const VIDEO_DIR = new URL('../../target/tmp/juice-video/', import.meta.url).pathname
await mkdir(DIR, { recursive: true })

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
const DESKTOP = { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 }
const SPARK_POOL = 96
const KEYS = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']

function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(2))
  return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

/** A page with the game's settings: calibration already offered, sound effects as given. */
async function open(options, sfx, extra = {}) {
  const context = await browser.newContext({ ...options, ...extra })
  await context.addInitScript((on) => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: on })), sfx)
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(`console: ${message.text().slice(0, 300)}`)
  })
  await page.goto(WEB, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.btn-now').click()
  await page.waitForFunction(() => typeof window.__beatmintJuice === 'function' && typeof window.__beatmintSongNow === 'function', null, { timeout: 60_000 })
  return { context, page }
}

const juice = (page) => page.evaluate(() => window.__beatmintJuice?.() ?? null)

/**
 * When the song started, on this script's clock: from the quickest of several readings, a
 * second into the lead-in, so a busy moment of the page cannot skew where keys are pressed.
 */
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
 * The same player every time: about ±25 ms of spread, every 11th note left alone (a miss),
 * and a stray tap after every 23rd (or, with `missEvery` 0, every note hit and no strays).
 * Each press is handed to the game `leadMs` ahead with the song time it is for. When the
 * browser stalls for longer than that, the frame loop can retire a missed note before a
 * press that comes before it in time, and the combo bonus of that press changes: the runs
 * that are compared hand presses over 400 ms ahead, so they depend on the input alone.
 */
async function startBot(page, missEvery = 11, leadMs = 80) {
  return page.evaluate(([missEvery, leadMs]) => {
    const notes = window.__beatmintNotes()
    let seed = 7
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const plan = []
    notes.forEach((note, index) => {
      const spread = Math.round((random() + random() + random() - 1.5) * 30)
      if (!missEvery || index % missEvery !== missEvery - 1) plan.push({ at: note.tMs + spread, lane: note.lane })
      if (missEvery && index % 23 === 22) plan.push({ at: note.tMs + 400, lane: (note.lane + 2) % 4 })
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
    return plan.length
  }, [missEvery, leadMs])
}

/** A whole run by the bot; the result the game hands on at the end, and the most sparks seen. */
async function scoredRun(on) {
  const { context, page } = await open(PHONE, on, { reducedMotion: on ? 'no-preference' : 'reduce' })
  const state = await juice(page)
  check(`sound effects are ${on ? 'on' : 'off'} as set`, state.sfxOn === on)
  check(`${on ? 'full' : 'reduced'} motion as the device asks`, state.motion === on)
  const presses = await startBot(page, 11, 400)
  let peakSparks = 0
  while (!(await page.evaluate(() => !!window.__beatmintResult))) {
    const now = await juice(page)
    if (now) peakSparks = Math.max(peakSparks, now.live.sparks)
    await page.waitForTimeout(50)
  }
  const result = await page.evaluate(() => window.__beatmintResult)
  await context.close()
  return { result, presses, peakSparks }
}

try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  const bossMode = config.bossMode === true
  console.log(`effects on and off give the same run${bossMode ? ' (with the boss)' : ''}`)
  const off = await scoredRun(false)
  const on = await scoredRun(true)
  const { summary } = on.result
  check('the bot hit and missed', summary.perfect > 0 && summary.great + summary.good > 0 && summary.miss > 0, JSON.stringify(summary))
  check('every press is in the input log', on.result.inputLog.length === on.presses && off.result.inputLog.length === off.presses, `${on.result.inputLog.length} of ${on.presses}`)
  check('the score and every count are the same', JSON.stringify(on.result.summary) === JSON.stringify(off.result.summary), `${JSON.stringify(on.result.summary)} vs ${JSON.stringify(off.result.summary)}`)
  check('the input log is the same, press for press', JSON.stringify(on.result.inputLog) === JSON.stringify(off.result.inputLog))
  check('every hit is judged the same', JSON.stringify(on.result.hits) === JSON.stringify(off.result.hits))
  if (bossMode) {
    check('the boss is beaten by this run', on.result.boss?.won === true, JSON.stringify(on.result.boss))
    // The boss's name and seed come from the level's hash, which covers the demo song's
    // bytes, and Chromium does not render that song bit for bit the same twice: two runs of
    // the demo meet differently named bosses whatever the effects. Everything else must match.
    const fight = ({ name, seed, ...rest }) => (name && seed ? JSON.stringify(rest) : null)
    check('the boss fight ends the same: hit points, damage, outcome, last word', fight(on.result.boss) === fight(off.result.boss), `${JSON.stringify(on.result.boss)} vs ${JSON.stringify(off.result.boss)}`)
  }
  check('sparks fly on hits, never more than the pool', on.peakSparks > 0 && on.peakSparks <= SPARK_POOL, `${on.peakSparks} at most`)
  check('fewer sparks with reduced motion', off.peakSparks < on.peakSparks, `${off.peakSparks} vs ${on.peakSparks}`)

  // ---- real key presses: from each key's event to the start of its sound
  console.log('from a key press to its sound (1280x720, keyboard)')
  const report = { measuredAt: new Date().toISOString(), userAgent: await browser.version() }
  {
    const { context, page } = await open(DESKTOP, true)
    const notes = await page.evaluate(() => window.__beatmintNotes())
    const songStart = await songClock(page)
    // Notes in the first 15 seconds, at least 120 ms apart, so each key is its own hit.
    const chosen = notes.filter((note, index) => note.tMs > 600 && note.tMs < 15_000 && (index === 0 || note.tMs - notes[index - 1].tMs >= 120))
    await Promise.all(
      chosen.map(
        (note) =>
          new Promise((resolve) =>
            setTimeout(
              () => page.keyboard.press(KEYS[note.lane]).then(resolve, resolve),
              Math.max(0, songStart + note.tMs - Date.now()),
            ),
          ),
      ),
    )
    await page.waitForTimeout(300)
    const state = await juice(page)
    const fromEvent = stats(state.sfxLatency.map((entry) => entry.fromEvent))
    const inHandler = stats(state.sfxLatency.map((entry) => entry.inHandler))
    report.unthrottled = { hits: state.sfxLatency.length, keys: chosen.length, fromEventToSoundStart: fromEvent, insideTheHandler: inHandler }
    console.log(`  ${state.sfxLatency.length} hits of ${chosen.length} keys: event -> sound started p50 ${fromEvent.p50Ms} ms, p95 ${fromEvent.p95Ms} ms, max ${fromEvent.maxMs} ms; in the handler p95 ${inHandler.p95Ms} ms`)
    check('most keys hit their note', state.sfxLatency.length >= chosen.length * 0.8, `${state.sfxLatency.length} of ${chosen.length}`)
    // From the moment the page's key handler has the event to the sound's start: all of it
    // is this game's code. Before that the event waits for the browser's main thread to be
    // free (the frame being drawn); that wait is the browser's and was there before these
    // effects (compare `node e2e/juice-compare.mjs`), so it is reported, not judged here.
    check('the game starts the sound within 5 ms of receiving the key (every press)', inHandler.maxMs < 5, JSON.stringify(inHandler))
    report.unthrottled.waitBeforeTheHandler = stats(state.sfxLatency.map((entry) => entry.fromEvent - entry.inHandler))

    // The button: mutes and unmutes in the middle of the run, remembered, the run goes on.
    const toggle = page.locator('[data-testid=sfx-toggle]')
    const logBefore = state.log.length
    const songBefore = await page.evaluate(() => window.__beatmintSongNow())
    check('the sound effects button shows they are on', (await toggle.getAttribute('aria-pressed')) === 'true')
    await toggle.click()
    check('one click mutes them', (await toggle.getAttribute('aria-pressed')) === 'false' && (await juice(page)).sfxOn === false)
    check('and the choice is remembered', await page.evaluate(() => JSON.parse(localStorage.getItem('beatmint.settings.v1')).sfx === false))
    const after = await juice(page)
    check('the run goes on: same song time line, same input log', after.log.length === logBefore && (await page.evaluate(() => window.__beatmintSongNow())) > songBefore)
    await toggle.click()
    check('another click brings them back', (await toggle.getAttribute('aria-pressed')) === 'true' && (await juice(page)).sfxOn === true)
    check('the button keeps no focus, so Space and Enter stay with the game', await page.evaluate(() => document.activeElement === document.body || !document.activeElement?.matches('[data-testid=sfx-toggle]')))
    await context.close()
  }

  // ---- the same, with the CPU slowed four times (as on a cheap phone)
  {
    const { context, page } = await open(DESKTOP, true)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    const notes = await page.evaluate(() => window.__beatmintNotes())
    const songStart = await songClock(page)
    const chosen = notes.filter((note, index) => note.tMs > 600 && note.tMs < 12_000 && (index === 0 || note.tMs - notes[index - 1].tMs >= 120))
    await Promise.all(chosen.map((note) => new Promise((resolve) => setTimeout(() => page.keyboard.press(KEYS[note.lane]).then(resolve, resolve), Math.max(0, songStart + note.tMs - Date.now())))))
    await page.waitForTimeout(300)
    const state = await juice(page)
    report.cpu4x = {
      hits: state.sfxLatency.length,
      keys: chosen.length,
      fromEventToSoundStart: stats(state.sfxLatency.map((entry) => entry.fromEvent)),
      insideTheHandler: stats(state.sfxLatency.map((entry) => entry.inHandler)),
      waitBeforeTheHandler: stats(state.sfxLatency.map((entry) => entry.fromEvent - entry.inHandler)),
    }
    console.log(`  CPU 4x slower: event -> sound started p50 ${report.cpu4x.fromEventToSoundStart.p50Ms} ms, p95 ${report.cpu4x.fromEventToSoundStart.p95Ms} ms; in the handler p95 ${report.cpu4x.insideTheHandler.p95Ms} ms`)
    await context.close()
  }
  await writeFile(`${DIR}latency.json`, JSON.stringify(report, null, 2) + '\n')

  // ---- pictures: sparks, the boss flinching, the boss bursting; and a short video
  console.log('screenshots and video (390x844)')
  await rm(VIDEO_DIR, { recursive: true, force: true })
  const { context, page } = await open(PHONE, true, { recordVideo: { dir: VIDEO_DIR, size: { width: 390, height: 844 } } })
  const shot = (name) => page.screenshot({ path: `${DIR}${name}-390x844.png` })
  // This player misses nothing, so no picture is taken in the red flash of a miss.
  await startBot(page, 0)
  // Many sparks, and not in the red flash of a miss.
  await page.waitForFunction(() => window.__beatmintSongNow() > 2500 && window.__beatmintJuice().live.sparks >= 24 && !document.querySelector('.boss-flash')?.getAnimations().length, null, { timeout: 30_000, polling: 'raf' })
  await shot('sparks')
  check('sparks are on screen after a run of hits', true)
  if (bossMode) {
    // The flinch and the red last 170 ms: held at 40 ms for the picture, then let go. The
    // bot plays on, so the next hit may neither cancel this one nor start another meanwhile.
    await page.waitForFunction(
      () => {
        const red = document.querySelector('.boss-hurt')
        const figure = document.querySelector('.boss-figure')
        const blinking = red?.getAnimations() ?? []
        if (!blinking.length) return false
        for (const animation of [...blinking, ...figure.getAnimations()]) {
          animation.pause()
          animation.currentTime = 40
          animation.cancel = () => {}
        }
        red.animate = figure.animate = () => null
        return true
      },
      null,
      { timeout: 30_000, polling: 'raf' },
    )
    check('the boss is red for that moment', await page.locator('.boss-hurt').evaluate((node) => Number(getComputedStyle(node).opacity) === 1 && getComputedStyle(node).backgroundImage.startsWith('url("data:image/png')))
    await shot('boss-hurt')
    await page.evaluate(() => {
      const figure = document.querySelector('.boss-figure')
      delete figure.animate
      delete document.querySelector('.boss-hurt').animate
      for (const animation of figure.getAnimations({ subtree: true })) {
        delete animation.cancel
        animation.play()
      }
    })
    check('a hit makes the boss flinch and blink red', true)
    await page.waitForFunction(() => document.querySelector('.play.boss-exploding'), null, { timeout: 60_000, polling: 'raf' })
    await page.waitForTimeout(120)
    await shot('boss-explode')
    const burst = await juice(page)
    check('the boss bursts into its pixels when its hit points run out', burst.live.pixels > 30, `${burst.live.pixels} pixels`)
    check('and is gone from its box', (await page.locator('.boss-figure').evaluate((node) => getComputedStyle(node).visibility)) === 'hidden')
    await page.waitForTimeout(150)
    await shot('boss-explode-late')
    await page.waitForTimeout(2200)
    check('the burst is over and its box is back', (await juice(page)).live.pixels === 0 && (await page.locator('.play.boss-exploding').count()) === 0)
    const video = page.video()
    await context.close()
    // The recording's last 12 seconds, as a small MP4: hits in the rage phase, the burst, and
    // play after it. (Its clock is not this script's, so the cut is counted from its end.)
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-sseof', '-12', '-i', await video.path(), '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '30', '-movflags', '+faststart', `${DIR}juice-390x844.mp4`])
    console.log('  video: docs/qa/juice/juice-390x844.mp4')
  } else {
    await context.close()
  }
  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
  console.log('juice e2e passed; screenshots, video and latency.json in docs/qa/juice/')
} catch (error) {
  console.error(error.message)
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const page of context.pages()) await page.screenshot({ path: new URL(`./failure-juice-${index}.png`, import.meta.url).pathname }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  await browser.close()
}
