// The host makes the next level without leaving the projector screen: a prompt becomes a
// song, a level with a boss and a minted NFT, and the screen switches to its QR code and
// boss. With the song service down, a backup song or an existing level does instead.
// Run by `just e2e-boss` after flow.mjs (BOSS_MODE=1, stand-in AI, local chain).
// Writes docs/screenshots/host-forge-*.png.
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const DIR = '../docs/screenshots/'
const SIZES = [
  { width: 1920, height: 1080 },
  { width: 390, height: 844 },
]
const steps = []
function check(name, condition, detail = '') {
  steps.push(name)
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []
try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  check('the server was started with BOSS_MODE=1', config.bossMode === true)
  const page = await (await browser.newContext({ viewport: SIZES[0] })).newPage()
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  const shots = async (name) => {
    for (const size of SIZES) {
      await page.setViewportSize(size)
      await page.waitForTimeout(150)
      await page.screenshot({ path: `${DIR}host-forge-${name}-${size.width}x${size.height}.png` })
    }
    await page.setViewportSize(SIZES[0])
  }
  const hostLevel = () => Number(/#\/host\/(\d+)$/.exec(page.url())?.[1] ?? 0)

  await page.goto(`${WEB}/#/host`)
  const forge = page.locator('[data-testid=host-forge]')
  await forge.waitFor({ timeout: 20_000 })
  const go = page.locator('[data-testid=host-forge-go]')
  await page.locator('[data-testid=host-prompt]').fill('หมอลำซิ่ง 150 bpm')
  check('without a wallet the host is told to connect one, and cannot start', (await go.isDisabled()) && (await page.locator('[data-testid=host-forge-wallet]').isVisible()))
  await page.locator('button', { hasText: 'ใช้ wallet ทดสอบ' }).first().click()
  await page.waitForFunction(() => !document.querySelector('[data-testid=host-forge-go]')?.disabled, null, { timeout: 15_000 })
  check('with a wallet the prompt can be sent', true)
  const before = await page.locator('.level-row').count()

  // ---- a prompt becomes a level; the song service is slowed so the wait can be seen
  await page.route('**/api/songs', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 6000))
    await route.continue()
  })
  await go.click()
  const status = page.locator('[data-testid=host-forge-status]')
  await status.waitFor({ timeout: 5000 })
  const big = await page.locator('.host-forge-now').evaluate((node) => ({ size: parseFloat(getComputedStyle(node).fontSize), text: node.textContent }))
  check('the wait is shown large enough for a projector', big.size >= 40 && big.text.includes('บอส'), JSON.stringify(big))
  await page.waitForFunction(() => Number(document.querySelector('.host-forge-wait b')?.textContent) >= 2, null, { timeout: 8000 })
  check('the seconds waited are counted on screen', true)
  check('the prompt box is locked while the level is being made', (await page.locator('[data-testid=host-prompt]').isDisabled()) && (await go.isDisabled()))
  await shots('waiting')
  await page.waitForURL(/#\/host\/\d+$/, { timeout: 90_000 })
  await page.unroute('**/api/songs')
  const made = hostLevel()
  check('the host screen switched to the new level by itself', made > 0, page.url())
  await page.locator('.host .qr path').waitFor({ timeout: 20_000 })
  const join = await page.locator('.host-url').textContent()
  check('the QR code is for the new level', join.endsWith(`/#/level/${made}`), join)
  const raid = page.locator('[data-testid=host-raid]')
  await raid.waitFor({ timeout: 15_000 })
  const name = (await page.locator('[data-testid=host-raid-name]').textContent()).trim()
  check("the new level's boss is on screen, made for its kind of music", ['พ่อใหญ่พิณไฟฟ้า', 'ขุนแคนม่วนคัก'].includes(name), name)
  const hp = (await page.locator('[data-testid=host-raid-hp]').textContent()).replace(/[^0-9/]/g, '').split('/')
  check('its shared hit points are full', hp[0] === hp[1] && Number(hp[0]) > 0, hp.join('/'))
  const metadata = await (await fetch(`${WEB}/api/raid/${made}`)).json()
  check('the level was stored with its prompt and boss', metadata.boss?.name === name && metadata.title.length > 0, JSON.stringify(metadata.boss?.name))
  await shots('ready')

  // ---- the song service is down: a backup song still makes a level
  await page.route('**/api/songs', (route) => route.abort())
  await page.locator('[data-testid=host-prompt]').fill('synthwave night drive')
  await page.locator('[data-testid=host-forge-go]').click()
  const failed = page.locator('[data-testid=host-forge-error]')
  await failed.waitFor({ timeout: 15_000 })
  check('a song service that is down is said so, with what to do next', (await failed.textContent()).includes('เพลงสำรอง'), await failed.textContent())
  check('the host screen still shows the level it had', hostLevel() === made && (await raid.isVisible()))
  const where = await failed.boundingBox()
  check('the message is at the top of the screen, above the boss', where.y >= 0 && where.y < 700 && where.y < (await raid.boundingBox()).y, JSON.stringify(where))
  check('backup songs are offered', await page.locator('[data-testid=host-backup-demo]').isEnabled())
  const old = page.locator('.host-forge-old .level-row')
  await old.first().waitFor({ timeout: 15_000 })
  check('so are the levels that already exist', (await old.count()) >= before + 1, `${await old.count()} levels`)
  await shots('service-down')
  await page.locator('[data-testid=host-backup-demo]').click()
  await page.locator('[data-testid=host-forge-status]').waitFor({ timeout: 5000 })
  const waiting = await page.locator('[data-testid=host-forge-status]').boundingBox()
  check('the wait for a level made from a level\'s own host screen is on screen too', waiting.y >= 0 && waiting.y + waiting.height <= 1080, JSON.stringify(waiting))
  await page.waitForFunction((last) => Number(/#\/host\/(\d+)$/.exec(location.hash)?.[1] ?? 0) > last, made, { timeout: 90_000 })
  const backup = hostLevel()
  await raid.waitFor({ timeout: 15_000 })
  check('a backup song became a new level with a boss, and the screen switched to it', backup > made && (await page.locator('[data-testid=host-raid-name]').textContent()).trim().length >= 4, page.url())

  // ---- or an existing level is picked
  await page.locator('[data-testid=host-prompt]').fill('anything')
  await page.locator('[data-testid=host-forge-go]').click()
  await failed.waitFor({ timeout: 15_000 })
  await old.first().waitFor({ timeout: 15_000 })
  // The level made from the prompt a moment ago, not the one on screen now.
  await old.filter({ has: page.locator('b', { hasText: new RegExp(`^#${made}$`) }) }).click()
  await page.waitForURL(new RegExp(`#/host/${made}$`), { timeout: 15_000 })
  await raid.waitFor({ timeout: 15_000 })
  await page.waitForFunction((wanted) => document.querySelector('[data-testid=host-raid-name]')?.textContent.trim() === wanted, name, { timeout: 15_000 })
  check('picking an existing level switches the host screen to it and its boss', hostLevel() === made, page.url())
  check('no uncaught errors in the page', pageErrors.length === 0, pageErrors.join(' | '))
  console.log(`\nHOST FORGE E2E PASSED: ${steps.length} checks`)
} catch (error) {
  console.error(`\n${error.message}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const open of context.pages()) {
      await open.screenshot({ path: `e2e/failure-host-forge-${index}.png` }).catch(() => {})
      console.error(`page ${index} text:`, (await open.locator('body').innerText().catch(() => '')).slice(0, 600).replace(/\n+/g, ' | '))
    }
  }
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  process.exitCode = 1
} finally {
  await browser.close()
}
