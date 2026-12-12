// Looks at a public address in a real browser without paying or changing anything:
// the page loads over HTTPS, the service worker takes over and holds the game's files, the
// level list and a leaderboard are read from the chain, and a level's song downloads and decodes.
// Run by `just tunnel-timing`. PUBLIC_URL is the address.
import { chromium } from 'playwright'

const URL_ = (process.env.PUBLIC_URL ?? 'https://beatmint.party').replace(/\/$/, '')
let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`  ${ok ? 'ok    ' : 'FAILED'} ${name}${detail ? ` (${detail})` : ''}`)
}

const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 412, height: 915 } })).newPage()
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
try {
  const started = Date.now()
  await page.goto(URL_, { waitUntil: 'load', timeout: 60_000 })
  await page.locator('.hero, .panel').first().waitFor({ timeout: 30_000 })
  check('the page opens over HTTPS', page.url().startsWith('https://'), `${Date.now() - started} ms to first screen`)

  const worker = await page.evaluate(async () => {
    const registration = await Promise.race([navigator.serviceWorker.ready, new Promise((resolve) => setTimeout(() => resolve(null), 30_000))])
    if (!registration) return null
    const names = await caches.keys()
    const files = names.length ? (await (await caches.open(names[0])).keys()).length : 0
    return { names, files }
  })
  check('the service worker is active and holds the game for offline use', !!worker && worker.files > 10, worker ? `${worker.names.join(',')} · ${worker.files} files` : 'no worker after 30 s')

  // The host screen is behind the host's passcode, which this check neither has nor needs.
  await page.goto(`${URL_}/#/host`)
  const gate = await page.locator('[data-testid=host-gate], [data-testid=host-closed]').first().waitFor({ timeout: 45_000 }).then(() => true, () => false)
  const closed = (await page.locator('[data-testid=host-closed]').count()) > 0
  check('the host screen is not shown without the passcode', gate && (await page.locator('.host').count()) === 0, closed ? 'CLOSED: the server has no HOST_PASSCODE' : 'asks for the passcode')
  const refused = await page.evaluate(async () => (await fetch('/api/host/session', { method: 'POST' })).status)
  check('the host routes refuse a request without the passcode', refused === 401 || refused === 503 || refused === 429, `HTTP ${refused}`)

  await page.goto(`${URL_}/#/levels`)
  const rows = page.locator('.level-row')
  const anyLevel = await rows.first().waitFor({ timeout: 45_000 }).then(() => true, () => false)
  check('the level list is read from the chain', anyLevel, anyLevel ? `${await rows.count()} levels` : 'no level listed: none minted on these contracts, or the RPC did not answer')
  if (anyLevel) {
    await rows.first().click()
    const level = await page.locator('.level-page').waitFor({ timeout: 45_000 }).then(() => true, () => false)
    check('a level page opens for a player, with no passcode', level)
  }

  const song = await page.evaluate(async () => {
    // Any level this server holds: the first one the level list linked to has its hash in metadata.
    const entries = performance.getEntriesByType('resource').map((entry) => entry.name)
    const hash = entries.map((name) => /\/api\/levels\/(0x[0-9a-f]{64})\//.exec(name)?.[1]).find(Boolean)
    if (!hash) return null
    const started = performance.now()
    const response = await fetch(`/api/levels/${hash}/audio.webm`)
    const bytes = await response.arrayBuffer()
    const downloaded = performance.now() - started
    const size = bytes.byteLength
    const context = new AudioContext()
    const decoded = await context.decodeAudioData(bytes)
    return { status: response.status, bytes: size, ms: Math.round(downloaded), cache: response.headers.get('cf-cache-status'), seconds: Math.round(decoded.duration) }
  })
  if (song) check("a level's song downloads and decodes", song.status === 200 && song.seconds > 4, `${song.bytes} B in ${song.ms} ms · cache ${song.cache} · ${song.seconds} s of audio`)
  else console.log('  --     no level with a song on this server was shown, so no song was timed')
  check('no errors in the page', errors.length === 0, errors.join(' | ').slice(0, 300))
} finally {
  await browser.close()
}
console.log(failed ? `PUBLIC CHECK FAILED: ${failed}` : 'PUBLIC CHECK PASSED')
process.exit(failed ? 1 : 0)
