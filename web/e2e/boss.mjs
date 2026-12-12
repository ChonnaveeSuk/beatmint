// The boss fight (Phase 1 of Boss Raid) in a headless browser, at projector and phone size:
//   a run that wins: boss and HP bar are shown, HP falls with hits, the rage phase is
//   announced ahead of time and is denser, the boss falls, the result says so;
//   a run that presses nothing: the boss attacks on every miss and survives, the result says so.
// Needs a server started with BOSS_MODE=1: `just e2e-boss`.
// Screenshots go to docs/screenshots/boss-<moment>-<size>.png.
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const DIR = new URL('../../docs/screenshots/', import.meta.url).pathname
await mkdir(DIR, { recursive: true })

const sizes = [
  { name: '1920x1080', context: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 } },
  { name: '390x844', context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } },
]

function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

const boss = (page) => page.evaluate(() => window.__beatmintBoss?.() ?? null)
const songNow = (page) => page.evaluate(() => window.__beatmintSongNow?.() ?? null)

/**
 * A stand-in player with a person's spread of timing (about ±25 ms). Each press is handed to
 * the game a little ahead of time with the moment it is meant for, so the run is the same
 * whether the headless browser draws at 60 frames a second or at 10.
 */
async function startBot(page) {
  await page.evaluate(() => {
    const notes = window.__beatmintNotes()
    let seed = 2024
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const plan = notes.map((note) => ({ at: note.tMs + Math.round((random() + random() + random() - 1.5) * 30) - 5, lane: note.lane })).sort((a, b) => a.at - b.at)
    let next = 0
    const timer = setInterval(() => {
      const now = window.__beatmintSongNow
      if (!now || !window.__beatmintPress) return clearInterval(timer)
      while (next < plan.length && plan[next].at - 80 <= now()) {
        window.__beatmintPress(plan[next].lane, plan[next].at)
        next++
      }
    }, 2)
  })
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []
try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  check('the server was started with BOSS_MODE=1', config.bossMode === true, `bossMode=${config.bossMode}; run this with: just e2e-boss`)

  for (const size of sizes) {
    console.log(`${size.name}`)
    const context = await browser.newContext(size.context)
    await context.addInitScript(() => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true })))
    let page = await context.newPage()
    page.on('pageerror', (error) => pageErrors.push(`${size.name}: ${error}`))
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(`${size.name} console: ${message.text().slice(0, 300)}`)
    })
    const shot = (moment) => page.screenshot({ path: `${DIR}boss-${moment}-${size.name}.png` })
    await page.goto(WEB, { waitUntil: 'networkidle' })
    await page.evaluate(() => document.fonts.ready)

    // ---- a run that wins
    await page.locator('.btn-now').click()
    await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && window.__beatmintBoss?.(), null, { timeout: 60_000 })
    const start = await boss(page)
    check('the boss starts with full hit points', start.hp === start.maxHp && start.maxHp > 0 && !start.defeated, JSON.stringify(start))
    await page.locator('[data-testid=boss]').waitFor()
    const box = await page.locator('[data-testid=boss]').boundingBox()
    check('the boss and its HP bar are at the top of the screen', box.y < size.context.viewport.height * 0.2 && box.x >= 0 && box.x + box.width <= size.context.viewport.width + 1, JSON.stringify(box))
    const said = page.locator('[data-testid=boss-say]')
    const opening = (await said.textContent()).trim()
    check('the boss opens the fight with a line', (await said.isVisible()) && (await said.getAttribute('data-line')) === 'opening' && opening.length >= 4, opening)
    const bubble = await said.boundingBox()
    check('the line is under the boss, clear of the hit line', bubble.y >= box.y + box.height - 2 && bubble.y + bubble.height < size.context.viewport.height * 0.4 && bubble.x >= 0 && bubble.x + bubble.width <= size.context.viewport.width + 1, JSON.stringify(bubble))
    await shot('say')
    const name = (await page.locator('[data-testid=boss-name]').textContent()).trim()
    check('the boss has a name', name.length >= 4, name)
    check('the boss is drawn', await page.locator('[data-testid=boss] canvas').evaluate((canvas) => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let painted = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) painted++
      return canvas.width === 16 && painted > 50
    }))
    const hpText = await page.locator('[data-testid=boss-hp]').textContent()
    check('the HP read-out shows full hit points', hpText.replaceAll(',', '') === `${start.maxHp} / ${start.maxHp}`, hpText)

    const { section } = start
    check('the level has a rage phase', section && section.endMs - section.startMs >= 6000, JSON.stringify(section))
    const notes = await page.evaluate(() => window.__beatmintNotes())
    const inside = notes.filter((note) => note.tMs >= section.startMs && note.tMs < section.endMs).length
    const lengthMs = notes.at(-1).tMs - notes[0].tMs
    const insideRate = inside / (section.endMs - section.startMs)
    const outsideRate = (notes.length - inside) / (lengthMs - (section.endMs - section.startMs))
    check('notes are denser in the rage phase than in the rest of the song', insideRate > outsideRate * 1.2, `${(insideRate * 1000).toFixed(2)} /s inside, ${(outsideRate * 1000).toFixed(2)} /s outside`)
    check('the rage phase starts after the opening', section.startMs >= notes[0].tMs + 5500, `${section.startMs} vs first note ${notes[0].tMs}`)

    // The song time of the first frame that shows the warning is noted inside the page, so
    // the measurement does not depend on how long this script takes to ask.
    await page.evaluate(() => {
      window.__warnedAt = undefined
      const watch = () => {
        if (window.__beatmintBoss?.()?.rage === 'warning') window.__warnedAt = window.__beatmintSongNow()
        else requestAnimationFrame(watch)
      }
      requestAnimationFrame(watch)
    })
    await startBot(page)
    await page.waitForFunction(() => window.__beatmintSongNow() > 4000, null, { timeout: 30_000 })
    const early = await boss(page)
    check('hits take hit points off the boss', early.hp < early.maxHp && early.damage > 0, JSON.stringify(early))
    await shot('play')

    await page.waitForFunction(() => window.__warnedAt !== undefined, null, { timeout: 60_000 })
    const warnedAt = await page.evaluate(() => window.__warnedAt)
    check('the warning comes 1 to 2 seconds before the rage phase', section.startMs - warnedAt >= 1000 && section.startMs - warnedAt <= 2000, `${Math.round(section.startMs - warnedAt)} ms ahead`)
    check('the warning is on screen', await page.locator('[data-testid=boss-warning]').isVisible())
    await shot('warning')
    await page.waitForFunction(() => window.__beatmintBoss()?.rage === 'rage', null, { timeout: 10_000 })
    check('the warning is gone once the rage phase starts', !(await page.locator('[data-testid=boss-warning]').isVisible()))
    check('the screen shows the rage phase', (await page.locator('.play').getAttribute('data-rage')) === 'rage' && (await page.locator('.boss-rage-tag').isVisible()))
    await page.waitForTimeout(1200)
    await shot('rage')

    // Either the boss falls, or the song ends first and the result screen comes up.
    await page.waitForFunction(() => window.__beatmintBoss?.()?.defeated || document.querySelector('[data-testid=boss-outcome]'), null, { timeout: 60_000 })
    const tally = await page.evaluate(() => [...document.querySelectorAll('.side-grades dd, .tally b')].map((node) => node.textContent).join(' '))
    check('a good run brings the boss down before the song ends', (await boss(page))?.defeated === true, `perfect great good miss: ${tally}`)
    check('the boss falls when its hit points run out', await page.locator('.play.boss-down').count() === 1)
    const halfLine = (await said.textContent()).trim()
    check('the boss spoke again when half its hit points were gone', (await said.getAttribute('data-line')) === 'half' && halfLine.length >= 4 && halfLine !== opening, halfLine)
    check('the HP read-out is at zero', (await page.locator('[data-testid=boss-hp]').textContent()).startsWith('0 /'))
    await shot('down')

    let outcome = page.locator('[data-testid=boss-outcome]')
    await outcome.waitFor({ timeout: 60_000 })
    const defeatLine = (await page.locator('[data-testid=boss-line]').textContent()).trim()
    check('the beaten boss has a last word on the result screen', defeatLine.length >= 6 && !defeatLine.includes(opening), defeatLine)
    check('the result screen says the boss was beaten', (await outcome.getAttribute('data-won')) === 'true' && (await outcome.textContent()).includes('ชนะ') && (await outcome.textContent()).includes(name), await outcome.textContent())
    await outcome.scrollIntoViewIfNeeded()
    await shot('result-win')

    check('the result screen offers another run', await page.locator('button', { hasText: 'เล่นอีกรอบ' }).isVisible())

    // ---- a run that presses nothing, in a fresh page so nothing carries over from the win
    await page.close()
    page = await context.newPage()
    page.on('pageerror', (error) => pageErrors.push(`${size.name}: ${error}`))
    await page.goto(WEB, { waitUntil: 'networkidle' })
    await page.evaluate(() => document.fonts.ready)
    await page.locator('.btn-now').click()
    await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && window.__beatmintBoss?.(), null, { timeout: 60_000 })
    // The first miss: the boss attacks.
    await page.waitForFunction(() => document.querySelector('.boss-flash')?.getAnimations().length > 0, null, { timeout: 30_000, polling: 'raf' })
    check('a miss makes the boss attack: the screen flashes red', true)
    await shot('attack')
    await page.waitForFunction(() => window.__beatmintSongNow() > 6000, null, { timeout: 30_000 })
    const idle = await boss(page)
    check('misses take nothing off the boss', idle.hp === idle.maxHp && idle.damage === 0, JSON.stringify(idle))
    outcome = page.locator('[data-testid=boss-outcome]')
    await outcome.waitFor({ timeout: 90_000 })
    const victoryLine = (await page.locator('[data-testid=boss-line]').textContent()).trim()
    check('the boss that survived gloats on the result screen', victoryLine.length >= 6 && victoryLine !== defeatLine, victoryLine)
    check('the result screen says the boss survived', (await outcome.getAttribute('data-won')) === 'false' && (await outcome.textContent()).includes('แพ้'), await outcome.textContent())
    await outcome.scrollIntoViewIfNeeded()
    await shot('result-lose')
    await context.close()
  }
  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
  console.log('boss e2e passed; screenshots in docs/screenshots/boss-*.png')
} catch (error) {
  console.error(error.message)
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const page of context.pages()) await page.screenshot({ path: new URL(`./failure-boss-${index}.png`, import.meta.url).pathname }).catch(() => {})
  }
  process.exitCode = 1
} finally {
  await browser.close()
}
