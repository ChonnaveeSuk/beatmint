// The second round of effects ("juice 2"), in a headless browser:
//   Minty never covers a note, a receptor, or the side panels, at phone, small phone, phone
//   held sideways, desktop and projector size, at the highest of its jumps;
//   the lanes' edges glow from 20 in a row and FEVER! holds from 50 until a miss, frame by frame;
//   the beat pulses on the beatmap's grid; a miss lights the red edges; Minty jumps, flinches,
//   dances and (with a boss) cheers;
//   "ลูกเล่น: เต็ม / น้อย": switches mid-run without touching the song or the input log, keeps
//   no focus, is remembered, starts at น้อย with reduced motion, and น้อย shows none of 3–6;
//   the buzz on a hit: one of 15 ms at most per hit tap, none when switched off, nothing at all
//   (and no error) on a browser without navigator.vibrate.
// The score staying the same with the effects on and off is juice.mjs's check (reduced motion
// is now the light set), and against main, juice2-compare.mjs's. Development builds only (the
// test hooks): `just e2e juice2.mjs`, or `just e2e-boss`.
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

/** A page in the play screen with the given settings and device options. */
async function open(options, settings = {}, init = null) {
  const context = await browser.newContext(options)
  await context.addInitScript((saved) => {
    if (!sessionStorage.getItem('juice2-seeded')) {
      localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, ...saved }))
      sessionStorage.setItem('juice2-seeded', '1')
    }
  }, settings)
  if (init) await context.addInitScript(init)
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(`console: ${message.text().slice(0, 300)}`)
  })
  await page.goto(WEB, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.btn-now').click()
  await page.waitForFunction(() => typeof window.__beatmintJuice === 'function' && typeof window.__beatmintPress === 'function', null, { timeout: 60_000 })
  return { context, page }
}

/** Every note hit on time but those numbered in `misses`, handed to the game 60 ms ahead. */
function startBot(page, misses = []) {
  return page.evaluate((misses) => {
    const skip = new Set(misses)
    const notes = window.__beatmintNotes()
    const plan = notes.map((note, index) => ({ at: note.tMs + ((index * 7) % 11) - 5, lane: note.lane, index })).filter((press) => !skip.has(press.index))
    let next = 0
    const timer = setInterval(() => {
      const now = window.__beatmintSongNow
      if (!now || !window.__beatmintPress) return clearInterval(timer)
      while (next < plan.length && plan[next].at - 60 <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
    return notes.length
  }, misses)
}

/** What the effects showed on every frame until the song reaches `untilMs`. */
function watch(page, untilMs) {
  return page.evaluate(
    (untilMs) =>
      new Promise((resolve) => {
        const frames = []
        const tick = () => {
          const song = window.__beatmintSongNow?.()
          if (song === undefined) return resolve(frames)
          const state = window.__beatmintJuice()
          frames.push({ song, combo: state.combo, effects: state.effects, ...state.flair, minty: state.flair.minty, missed: state.summary.miss })
          if (song < untilMs) requestAnimationFrame(tick)
          else resolve(frames)
        }
        requestAnimationFrame(tick)
      }),
    untilMs,
  )
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  const bossMode = config.bossMode === true

  // ---- where Minty stands
  console.log('Minty never covers a note, a receptor or a side panel')
  for (const [label, options] of [
    ['390x844 phone', PHONE],
    ['360x640 small phone', { viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }],
    ['844x390 phone held sideways', { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }],
    ['1280x720 desktop', { viewport: { width: 1280, height: 720 } }],
    ['1920x1080 projector', { viewport: { width: 1920, height: 1080 } }],
  ]) {
    const { context, page } = await open(options)
    await page.waitForFunction(() => window.__beatmintSongNow() > 300, null, { timeout: 20_000 })
    const { flair } = await page.evaluate(() => window.__beatmintJuice())
    const { minty, field } = flair
    const canvas = await page.locator('.play-stage canvas').boundingBox()
    check(`${label}: Minty is shown`, minty.visible, JSON.stringify(minty))
    check(`${label}: on the screen at the top of its jump`, minty.left >= 0 && minty.right <= field.width && minty.top >= 0 && minty.bottom <= field.height + 1, JSON.stringify({ minty, field }))
    const notesAndReceptors = { left: field.left, right: field.right, top: 0, bottom: field.receptorsBottom }
    check(`${label}: never over the lanes or the receptors`, !overlaps(minty, notesAndReceptors), JSON.stringify({ minty, notesAndReceptors }))
    // On the page: clear of the side panels' words, the boss and anything else drawn over the stage.
    const onPage = { left: canvas.x + minty.left, right: canvas.x + minty.right, top: canvas.y + minty.top, bottom: canvas.y + minty.bottom }
    const panels = await page.evaluate(() =>
      [...document.querySelectorAll('.play-side > *, .boss, .play-bar')]
        .filter((node) => getComputedStyle(node).display !== 'none' && getComputedStyle(node.closest('.play-side') ?? node).display !== 'none')
        .map((node) => {
          const rect = node.getBoundingClientRect()
          return { name: node.className, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
        })
        .filter((rect) => rect.right > rect.left && rect.bottom > rect.top),
    )
    const covered = panels.filter((rect) => overlaps(onPage, rect))
    check(`${label}: clear of the panels, the boss and the play bar`, covered.length === 0, JSON.stringify(covered.map((rect) => rect.name)))
    await context.close()
  }

  // ---- a whole run with full effects: combo lights, fever, beat, miss, Minty's moves
  console.log('full effects through a run (390x844)')
  {
    const { context, page } = await open(PHONE)
    const notes = await startBot(page, [60])
    const frames = await watch(page, 26_000)
    const played = frames.filter((frame) => frame.song > 0)
    check('the run reached a combo of 50 and then missed', played.some((frame) => frame.combo >= 50) && played.some((frame) => frame.missed > 0), `${notes} notes`)
    // The stage draws a frame behind the judge at most: compare with the frame before too.
    const steady = played.filter((frame, index) => index > 0 && played[index - 1].combo === frame.combo)
    check('the lanes glow exactly from 20 in a row', steady.every((frame) => (frame.glow > 0) === (frame.combo >= 20)), JSON.stringify(steady.find((frame) => (frame.glow > 0) !== (frame.combo >= 20))))
    check('FEVER! holds exactly from 50 in a row until the miss', steady.every((frame) => frame.fever === frame.combo >= 50), JSON.stringify(steady.find((frame) => frame.fever !== frame.combo >= 50)))
    const missedAt = played.find((frame) => frame.missed > 0)
    check('the miss lit the red edges', played.some((frame) => frame.missRed > 0.2 && frame.song - missedAt.song < 300))
    const first = played.find((frame) => frame.song > 2000)
    const last = played.at(-1)
    const beatsPerMinute = ((last.beatNumber - first.beatNumber) / (last.song - first.song)) * 60_000
    check('the beat follows the beatmap grid (Demo Loop 124: 124 BPM)', Math.abs(beatsPerMinute - 124) < 3, beatsPerMinute.toFixed(1))
    check('and pulses', played.some((frame) => frame.beat > 0.3) && played.some((frame) => frame.beat < 0.05))
    const poses = new Set(played.map((frame) => frame.minty.pose))
    for (const pose of ['idle', 'jump', 'flinch']) check(`Minty: ${pose}`, poses.has(pose), [...poses].join(' '))
    check('Minty dances in the fever', poses.has('danceL') && poses.has('danceR'), [...poses].join(' '))
    if (bossMode) {
      // The boss falls within the frames watched, or later in the song.
      const cheered = poses.has('cheer') || (await page.waitForFunction(() => window.__beatmintJuice?.().flair.minty.pose === 'cheer', null, { timeout: 15_000, polling: 'raf' }).then(() => true, () => false))
      check('Minty cheers when the boss falls', cheered && (await page.evaluate(() => window.__beatmintBoss?.()?.defeated ?? true)), [...poses].join(' '))
    }
    await context.close()
  }

  // ---- the button
  console.log('"ลูกเล่น: เต็ม / น้อย"')
  for (const reducedMotion of ['no-preference', 'reduce']) {
    const { context, page } = await open({ ...PHONE, reducedMotion })
    const toggle = page.locator('[data-testid=fx-toggle]')
    const startsFull = reducedMotion === 'no-preference'
    await page.waitForFunction(() => window.__beatmintSongNow() > 800, null, { timeout: 20_000 })
    check(`starts at ${startsFull ? 'เต็ม' : 'น้อย'} (${reducedMotion})`, (await toggle.textContent()).trim() === `ลูกเล่น: ${startsFull ? 'เต็ม' : 'น้อย'}` && (await page.evaluate(() => window.__beatmintJuice().effects)) === (startsFull ? 'full' : 'lite'))
    const logBefore = await page.evaluate(() => window.__beatmintInput().log.length)
    const songBefore = await page.evaluate(() => window.__beatmintSongNow())
    await toggle.tap()
    await page.waitForTimeout(150)
    const now = await page.evaluate(() => window.__beatmintJuice())
    check('one tap switches it', (await toggle.textContent()).trim() === `ลูกเล่น: ${startsFull ? 'น้อย' : 'เต็ม'}` && now.effects === (startsFull ? 'lite' : 'full'))
    check('the run goes on: same input log, the song moving', now.log.length === logBefore && (await page.evaluate(() => window.__beatmintSongNow())) > songBefore)
    check('it keeps no focus', await page.evaluate(() => !document.activeElement?.matches('[data-testid=fx-toggle]')))
    check('and is remembered', await page.evaluate((want) => JSON.parse(localStorage.getItem('beatmint.settings.v1')).effects === want, startsFull ? 'lite' : 'full'))
    if (startsFull) {
      // น้อย: none of 3–6, whatever the combo.
      await startBot(page, [40])
      const frames = (await watch(page, 18_000)).filter((frame) => frame.song > 1500)
      check('น้อย: no glow, fever, beat, red edges or Minty even past 20 and 50 in a row and a miss', frames.some((frame) => frame.combo >= 20) && frames.every((frame) => frame.glow === 0 && !frame.fever && frame.beat === 0 && frame.missRed === 0 && !frame.minty.visible), JSON.stringify(frames.find((frame) => frame.glow || frame.fever || frame.beat || frame.missRed || frame.minty.visible)))
    }
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('.btn-now').click()
    await page.waitForFunction(() => typeof window.__beatmintJuice === 'function', null, { timeout: 60_000 })
    check('a new run starts where it was left', (await toggle.textContent()).trim() === `ลูกเล่น: ${startsFull ? 'น้อย' : 'เต็ม'}`)
    await context.close()
  }

  // ---- the buzz
  console.log('the buzz on a hit (390x844, real taps)')
  const recordBuzzes = (supported) => {
    window.__buzzes = []
    if (supported) {
      Navigator.prototype.vibrate = function (pattern) {
        window.__buzzes.push(pattern)
        return true
      }
    } else {
      delete Navigator.prototype.vibrate
    }
  }
  for (const [label, vibrate, supported] of [
    ['on', true, true],
    ['switched off', false, true],
    ['a browser without it', true, false],
  ]) {
    const { context, page } = await open(PHONE, { vibrate }, `(${recordBuzzes})(${supported})`)
    await page.waitForFunction(() => window.__beatmintSongNow() > -1500, null, { timeout: 20_000 })
    let best = { roundTrip: Infinity, start: 0 }
    for (let reading = 0; reading < 6; reading++) {
      const before = Date.now()
      const song = await page.evaluate(() => window.__beatmintSongNow())
      const after = Date.now()
      if (after - before < best.roundTrip) best = { roundTrip: after - before, start: (before + after) / 2 - song }
    }
    const notes = (await page.evaluate(() => window.__beatmintNotes())).filter((note, index, all) => note.tMs > 500 && note.tMs < 6000 && (index === 0 || note.tMs - all[index - 1].tMs > 150))
    const stage = await page.locator('.play-stage').boundingBox()
    const { field } = (await page.evaluate(() => window.__beatmintJuice())).flair
    const laneWidth = (field.right - field.left) / 4
    await Promise.all(
      notes.map(
        (note) =>
          new Promise((resolve) =>
            setTimeout(() => page.touchscreen.tap(stage.x + field.left + laneWidth * (note.lane + 0.5), stage.y + stage.height - 60).then(resolve, resolve), Math.max(0, best.start + note.tMs - 50 - Date.now())),
          ),
      ),
    )
    await page.waitForTimeout(300)
    const { buzzes, hits } = await page.evaluate(() => {
      const summary = window.__beatmintJuice().summary
      return { buzzes: window.__buzzes, hits: summary.perfect + summary.great + summary.good }
    })
    // A tap reaches the page some 50 ms after it is sent here, so each is sent that much early;
    // a slow moment still makes some miss, and the check is one buzz per hit, whatever the count.
    check(`${label}: the taps hit notes`, hits >= 3, `${hits} of ${notes.length}`)
    if (vibrate && supported) check('one buzz per hit, 15 ms at most', buzzes.length === hits && buzzes.every((ms) => ms > 0 && ms <= 15), JSON.stringify(buzzes))
    else check(`${label}: no buzz`, buzzes.length === 0, JSON.stringify(buzzes))
    await context.close()
  }

  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
  console.log('juice2 e2e passed')
} catch (error) {
  console.error(error.message)
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const page of context.pages()) await page.screenshot({ path: new URL(`./failure-juice2-${index}.png`, import.meta.url).pathname }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  await browser.close()
}
