// Checks the release build through a public tunnel, on a local chain: run `just tunnel local`
// in one terminal, then `just tunnel-check` in another. The creator works at this machine
// (http://localhost:8787); the phone comes in through the public HTTPS address.
import { chromium } from 'playwright'

const PUBLIC = (process.env.TUNNEL_URL ?? '').replace(/\/$/, '')
const LOCAL = process.env.E2E_LOCAL_URL ?? 'http://localhost:8787'
const CREATOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
if (!/^https:\/\//.test(PUBLIC)) {
  console.error('set TUNNEL_URL to the https address printed by `just tunnel local`')
  process.exit(1)
}

const steps = []
function check(name, condition, detail = '') {
  steps.push(name)
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}
const button = (on, text) => on.locator('button', { hasText: text }).first()
const rpcVia = async (base, method) => {
  const response = await fetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }) })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

try {
  // ---- plain requests through the tunnel
  const config = await (await fetch(`${PUBLIC}/api/config`)).json()
  check('the server knows its public address', config.publicBaseUrl === PUBLIC, config.publicBaseUrl)
  check('the chain is reached through the server', config.chain?.rpcUrl === '/rpc' && (await rpcVia(PUBLIC, 'eth_chainId')).body.result === '0x7a69')
  for (const method of ['eth_accounts', 'eth_sendTransaction', 'anvil_setBalance', 'evm_mine']) {
    const reply = await rpcVia(PUBLIC, method)
    check(`${method} is refused from the internet`, reply.status === 403 && reply.body.error === 'rpc_method_not_allowed', `${reply.status} ${JSON.stringify(reply.body)}`)
  }
  check('the chain test wallets still work from this machine', Array.isArray((await rpcVia(LOCAL, 'eth_accounts')).body.result))

  // ---- creator at this machine: prompt → song → mint with a test wallet
  const creator = await browser.newPage()
  creator.on('pageerror', (error) => pageErrors.push(`creator: ${error}`))
  await creator.goto(LOCAL)
  await creator.locator('textarea[aria-label=prompt]').fill('tunnel rehearsal disco')
  await creator.locator('.hero-prompt button[type=submit]').click()
  await button(creator, 'MINT').waitFor({ timeout: 60_000 })
  await button(creator, 'ใช้ wallet ทดสอบ').click()
  await creator.locator('select[aria-label=account]').selectOption(CREATOR)
  await creator.waitForTimeout(500)
  await button(creator, 'MINT').click()
  await creator.locator('.level-page').waitFor({ timeout: 30_000 })
  const level = Number(await creator.locator('.level-page').getAttribute('data-level'))
  check('a level was minted from the release build', level >= 1, String(level))

  // ---- host screen opened as localhost still points phones at the public address
  await creator.goto(`${LOCAL}/#/host/${level}`)
  await creator.locator('[data-testid=host-passcode]').fill(process.env.HOST_PASSCODE ?? '')
  await creator.locator('[data-testid=host-passcode-go]').click()
  await creator.locator('.host .qr path').waitFor({ timeout: 15_000 })
  const joinUrl = await creator.locator('.host-url').textContent()
  check('the host QR code uses the public address, not localhost', joinUrl === `${PUBLIC.replace('https://', '')}/#/level/${level}`, joinUrl)
  check('the host screen does not warn about localhost', (await creator.locator('.host-join .warn').count()) === 0)
  const playsBefore = parseInt(await creator.locator('[data-testid=host-plays]').textContent(), 10)

  // ---- song progress arrives stage by stage through the tunnel, not all at the end
  const stream = await fetch(`${PUBLIC}/api/songs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: `tunnel progress check ${Date.now()}` }) })
  const arrivals = []
  const decoder = new TextDecoder()
  for await (const chunk of stream.body) {
    for (const name of decoder.decode(chunk, { stream: true }).match(/"stage":"\w+"|event: done/g) ?? []) arrivals.push({ name, at: performance.now() })
  }
  const first = arrivals[0]
  const last = arrivals[arrivals.length - 1]
  check('song progress is streamed: the first stage arrives well before the song is done', arrivals.length >= 3 && last.name === 'event: done' && last.at - first.at > 1000, JSON.stringify(arrivals.map((a) => `${a.name}@${Math.round(a.at - first.at)}ms`)))
  const visitor = await browser.newPage()
  visitor.on('pageerror', (error) => pageErrors.push(`visitor: ${error}`))
  await visitor.goto(PUBLIC)
  await visitor.locator('textarea[aria-label=prompt]').fill('tunnel visitor ambient')
  await visitor.locator('.hero-prompt button[type=submit]').click()
  await visitor.locator('[data-testid=preview-count]').waitFor({ timeout: 90_000 })
  check('a visitor on the public address can make a song and see its notes', true)
  await visitor.close()

  // ---- phone through the tunnel
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await phone.newPage()
  page.on('pageerror', (error) => pageErrors.push(`phone: ${error}`))
  await page.goto(`${PUBLIC}/#/level/${level}`)
  await page.locator('.guest-tag').waitFor({ timeout: 20_000 })
  check('the page is a secure context (HTTPS)', await page.evaluate(() => window.isSecureContext))
  check('a guest wallet was made and kept in this browser', await page.evaluate(() => /^0x[0-9a-f]{64}$/.test(localStorage.getItem('beatmint.guest.key') ?? '')))

  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
  await page.reload()
  await page.locator('.guest-tag').waitFor({ timeout: 20_000 })
  check('the offline service worker is installed and in control', await page.evaluate(() => navigator.serviceWorker.controller !== null))
  await phone.setOffline(true)
  await page.goto(`${PUBLIC}/`)
  await page.reload()
  const offlineTitle = await page.locator('h1').first().textContent({ timeout: 10_000 }).catch(() => null)
  check('the app still opens with the network gone', offlineTitle !== null, String(offlineTitle))
  await phone.setOffline(false)

  await page.goto(`${PUBLIC}/#/level/${level}`)
  await page.reload()
  await button(page, 'PAY TO PLAY').tap({ timeout: 30_000 })
  await page.locator('.play-stage canvas').waitFor({ timeout: 60_000 })
  check('a guest on a phone paid through the relayer and the game started', true)
  await creator.waitForFunction((before) => parseInt(document.querySelector('[data-testid=host-plays]')?.textContent ?? '0', 10) > before, playsBefore, { timeout: 15_000 })
  check('the host screen counted the play without a reload', true)

  check('no uncaught errors in the pages', pageErrors.length === 0, pageErrors.join(' | '))
  console.log(`TUNNEL CHECK PASSED: ${steps.length} checks (level ${level})`)
} catch (error) {
  console.error(String(error.message ?? error))
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  process.exitCode = 1
} finally {
  await browser.close()
}
