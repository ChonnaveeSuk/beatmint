// Screenshots of the home and play screens at projector size (1920x1080) and phone size
// (390x844), plus frame timing of the play screen. Run with the product up on a local chain:
//   just shots before   /   just shots after
// Files go to docs/screenshots/<label>-<screen>-<size>.png. Frame times come from a headless
// browser that draws in software (no GPU), so compare runs with each other, not with 60 fps.
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const LABEL = process.env.SHOT_LABEL ?? 'after'
const DIR = new URL('../../docs/screenshots/', import.meta.url).pathname
await mkdir(DIR, { recursive: true })

const sizes = [
  { name: '1920x1080', context: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 } },
  { name: '390x844', context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } },
]
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const report = {}
const button = (page, text) => page.locator('button', { hasText: text }).first()

try {
  for (const size of sizes) {
    const context = await browser.newContext(size.context)
    const page = await context.newPage()
    const shot = (screen) => page.screenshot({ path: `${DIR}${LABEL}-${screen}-${size.name}.png` })
    await page.goto(WEB, { waitUntil: 'networkidle' })
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(600)
    await shot('home')
    const now = await page.locator('.btn-now').boundingBox().catch(() => null)
    if (now) console.log(`${size.name}: "play now" ends at y=${Math.round(now.y + now.height)} of ${size.context.viewport.height} (${now.y + now.height <= size.context.viewport.height ? 'on the first screen' : 'NEEDS SCROLLING'})`)

    // A level from a prompt, as a first-time visitor would make one.
    const prompt = page.locator('textarea[aria-label=prompt]')
    await prompt.fill('synthwave ขับรถกลางคืน เร็ว มันส์')
    await page.locator('form.prompt button[type=submit], form.hero-prompt button[type=submit]').first().click()
    await page.locator('.btn-start:not([disabled])').first().waitFor({ timeout: 60_000 })
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${DIR}${LABEL}-home-ready-${size.name}.png`, fullPage: true })

    await page.locator('.btn-start').first().click()
    // New players are offered calibration first; skip it.
    const skip = button(page, 'ข้าม')
    await Promise.race([page.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 }), skip.waitFor({ timeout: 30_000 }).then(() => skip.click())])
    await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
    await page.waitForFunction(() => window.__beatmintSongNow() > -1500, null, { timeout: 30_000 })
    await shot('play-countdown')

    // A stand-in player, when this build exposes the notes: human-like timing, some skipped.
    await page.evaluate(() => {
      const notes = window.__beatmintNotes?.()
      if (!notes) return
      const codes = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
      let seed = 4242
      const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
      const plan = notes.filter((_, index) => index % 9 !== 8).map((note) => ({ at: note.tMs + Math.round((random() + random() + random() - 1.5) * 40) - 12, lane: note.lane }))
      let next = 0
      const timer = setInterval(() => {
        const songNow = window.__beatmintSongNow
        if (!songNow) return clearInterval(timer)
        while (next < plan.length && plan[next].at <= songNow()) window.dispatchEvent(new KeyboardEvent('keydown', { code: codes[plan[next++].lane] }))
      }, 2)
    })
    await page.waitForFunction(() => window.__beatmintSongNow() > 9000, null, { timeout: 60_000 })
    await shot('play')

    // Ten seconds of frames: time between frames, and (when the build reports it) the time
    // the game's own code takes inside each frame.
    report[size.name] = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const gaps = []
          window.__beatmintFrameCost?.(true)
          let last = performance.now()
          const end = last + 10_000
          const tick = (now) => {
            gaps.push(now - last)
            last = now
            if (now < end) return requestAnimationFrame(tick)
            const stats = (values) => {
              if (!values?.length) return null
              const sorted = [...values].sort((a, b) => a - b)
              const at = (q) => Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(2))
              return { frames: sorted.length, meanMs: Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)), p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) }
            }
            const interval = stats(gaps)
            resolve({ renderer: document.querySelector('canvas') ? 'canvas' : 'none', frameInterval: { ...interval, fps: Number((1000 / interval.meanMs).toFixed(1)), over20Ms: gaps.filter((gap) => gap > 20).length }, gameCodePerFrame: stats(window.__beatmintFrameCost?.(false)) })
          }
          requestAnimationFrame(tick)
        }),
    )
    console.log(size.name, JSON.stringify(report[size.name]))
    await context.close()

    // A newcomer who presses nothing: after five misses the hint comes up.
    const idle = await browser.newContext(size.context)
    const idlePage = await idle.newPage()
    await idle.addInitScript(() => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true })))
    await idlePage.goto(WEB, { waitUntil: 'networkidle' })
    if (await idlePage.locator('.btn-now').count()) {
      await idlePage.locator('.btn-now').click()
      await idlePage.locator('.play-hint').waitFor({ timeout: 60_000 })
      await idlePage.waitForTimeout(300)
      await idlePage.screenshot({ path: `${DIR}${LABEL}-play-hint-${size.name}.png` })
    }
    await idle.close()
  }
  await writeFile(`${DIR}${LABEL}-frame-times.json`, JSON.stringify(report, null, 2) + '\n')
  console.log(`screenshots and ${LABEL}-frame-times.json written to docs/screenshots/`)
} catch (error) {
  console.error(`SHOTS FAILED: ${error.message}`)
  process.exitCode = 1
} finally {
  await browser.close()
}
