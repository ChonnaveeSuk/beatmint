// Party mode on a local chain: the host screen on a projector-sized page, and a guest on a
// phone-sized touch screen who joins, plays with real (CDP) touch events and shows up on
// the host's leaderboard. Run by `just e2e` after flow.mjs, which leaves level 1 behind.
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const LEVEL = Number(process.env.E2E_LEVEL ?? 1)

const steps = []
function check(name, condition, detail = '') {
  steps.push(name)
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return { n: sorted.length, median: sorted[sorted.length >> 1] ?? 0, max: sorted[sorted.length - 1] ?? 0 }
}


/** The host screen asks for the host's passcode once per tab; this run's is in HOST_PASSCODE. */
async function enterHost(page) {
  const gate = page.locator('[data-testid=host-passcode]')
  await gate.waitFor({ timeout: 20_000 })
  await gate.fill(process.env.HOST_PASSCODE ?? '')
  await page.locator('[data-testid=host-passcode-go]').click()
  await gate.waitFor({ state: 'detached', timeout: 15_000 })
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

try {
  // ---- host screen
  const hostPage = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
  hostPage.on('pageerror', (error) => pageErrors.push(`host: ${error}`))
  await hostPage.goto(`${WEB}/#/host/${LEVEL}`)
  check('the host screen asks for a passcode before it shows anything', (await hostPage.locator('[data-testid=host-passcode]').waitFor({ timeout: 20_000 }).then(() => true)) && (await hostPage.locator('.host').count()) === 0)
  await enterHost(hostPage)
  await hostPage.locator('.host .qr path').waitFor({ timeout: 15_000 })
  const url = await hostPage.locator('.host-url').textContent()
  check('host screen shows a QR code for the level', url.endsWith(`/#/level/${LEVEL}`), url)
  check('host screen warns that phones cannot reach localhost', (await hostPage.locator('.host-join .warn').count()) === 1)
  const relayerLine = hostPage.locator('[data-testid=relayer-balance]')
  await relayerLine.waitFor()
  check('host screen shows the relayer balance, not low', (await relayerLine.getAttribute('data-low')) === 'false', await relayerLine.textContent())
  const playsBefore = parseInt(await hostPage.locator('[data-testid=host-plays]').textContent(), 10)
  const rowsBefore = await hostPage.locator('.host-ranks li').count()
  await hostPage.goto(`${WEB}/#/host`)
  await hostPage.locator('.level-row').first().click()
  check('the level picker leads to a host screen', /#\/host\/\d+$/.test(hostPage.url()), hostPage.url())
  await hostPage.goto(`${WEB}/#/host/${LEVEL}`)

  // ---- the raid on the host screen (only with BOSS_MODE=1 on the server)
  const bossMode = (await (await fetch(`${WEB}/api/config`)).json()).bossMode === true
  const raidBox = hostPage.locator('[data-testid=host-raid]')
  const raidNumber = async (id) => Number((await hostPage.locator(`[data-testid=${id}]`).textContent()).replace(/[^0-9/]/g, '').split('/')[0])
  let raidBefore = null
  if (bossMode) {
    await raidBox.waitFor({ timeout: 15_000 })
    raidBefore = await (await fetch(`${WEB}/api/raid/${LEVEL}`)).json()
    await hostPage.waitForFunction(() => document.querySelector('[data-testid=host-raid]')?.dataset.feed === 'stream', null, { timeout: 8000 })
    check('the host screen shows the boss, kept up to date by a stream', true)
    check('the boss on the host screen is big and has a name', (await hostPage.locator('[data-testid=host-raid] canvas').boundingBox()).width >= 120 && (await hostPage.locator('[data-testid=host-raid-name]').textContent()).trim().length >= 4)
    check('the host screen shows the shared hit points', (await raidNumber('host-raid-hp')) === raidBefore.hp, `${await hostPage.locator('[data-testid=host-raid-hp]').textContent()} vs ${raidBefore.hp}`)
    check('the host screen counts who is in the fight', (await raidNumber('host-raid-players')) === raidBefore.players)
  } else {
    await hostPage.waitForTimeout(1500)
    check('with boss mode off the host screen has no boss', (await raidBox.count()) === 0)
  }

  // ---- phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true })
  const page = await phone.newPage()
  // The precise clock stamps a press with the moment the screen was touched. (The default
  // clock stamps it when the game handles it, to the nearest audio clock step.)
  await phone.addInitScript(() => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ preciseClock: true })))
  page.on('pageerror', (error) => pageErrors.push(`phone: ${error}`))
  await page.goto(`${WEB}/#/level/${LEVEL}`)
  await page.locator('.guest-tag').waitFor({ timeout: 15_000 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  check('the level page fits a phone screen without sideways scrolling', overflow <= 0, `${overflow}px too wide`)
  // The link is drawn once the level has been read from the chain.
  await page.locator('[data-testid=calibrate-link]').waitFor({ timeout: 30_000 })
  check('the level page has a small calibrate link', true)
  await page.locator('button', { hasText: 'PAY TO PLAY' }).tap()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
  check('a guest on a phone paid by tapping and the game started without a calibration offer', (await page.locator('.offer').count()) === 0)
  if (bossMode) {
    // Paying is joining: the host counts the new player within a second, before they finish.
    await hostPage.waitForFunction((before) => Number(document.querySelector('[data-testid=host-raid-players]')?.textContent.replace(/[^0-9]/g, '')) === before + 1, raidBefore.players, { timeout: 3000 })
    check('the host screen counted the new player as soon as they paid', true)
    check('the phone shows the shared boss, marked as a raid', (await page.locator('.boss-raid-tag').count()) === 1 && (await page.locator('[data-testid=boss-hp]').textContent()).replaceAll(',', '').endsWith(`/ ${raidBefore.maxHp}`), await page.locator('[data-testid=boss-hp]').textContent())
  }

  const canvas = await page.locator('.play-stage canvas').boundingBox()
  check('the playfield is portrait and fills the screen width', canvas.width === 390 && canvas.height > canvas.width, `${canvas.width}x${canvas.height}`)
  const laneWidth = Math.min(120, Math.floor((canvas.width * 0.92) / 4))
  const left = canvas.x + (canvas.width - laneWidth * 4) / 2
  const laneX = (lane) => left + laneWidth * (lane + 0.5)
  const y = canvas.y + canvas.height - 110
  const cdp = await phone.newCDPSession(page)
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([lane, id]) => ({ x: laneX(lane), y, id })) })
  const input = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__beatmintInput())))

  // Multi-touch during the lead-in (these land before any note, so they are stray taps).
  await touch('touchStart', [[0, 1], [3, 2]])
  await touch('touchEnd', [])
  let { log } = await input()
  check('two fingers landing together register as two lanes', log.length === 2 && new Set(log.map((e) => e.lane)).size === 2 && log.some((e) => e.lane === 0) && log.some((e) => e.lane === 3), JSON.stringify(log))
  // One touch event, two fingers: the same timestamp. They may still differ by one step of
  // the audio clock's own report moving between the two handlers: a few ms on an idle machine,
  // up to about 12 ms on a busy one. Tens of ms would be a press stamped when handled.
  check('and carry the same moment (precise clock)', Math.abs(log[0].tMs - log[1].tMs) <= 15, JSON.stringify(log))
  await touch('touchStart', [[1, 1]])
  await touch('touchStart', [[1, 1], [2, 2]])
  await touch('touchEnd', [])
  ;({ log } = await input())
  check('a second finger registers while the first is still down', log.length === 4 && log[2].lane === 1 && log[3].lane === 2, JSON.stringify(log.slice(2)))
  // A touch in the margin beside the playfield counts for the nearest lane.
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: canvas.x + 2, y, id: 1 }] })
  await touch('touchEnd', [])
  ;({ log } = await input())
  check('a tap in the side margin counts for the edge lane', log.length === 5 && log[4].lane === 0, JSON.stringify(log.slice(4)))
  // Fast double taps must not zoom, scroll or select.
  for (let i = 0; i < 3; i++) {
    await touch('touchStart', [[2, 1]])
    await touch('touchEnd', [])
  }
  const view = await page.evaluate(() => ({ scale: window.visualViewport.scale, x: window.scrollX, y: window.scrollY, selected: String(getSelection()) }))
  check('double taps do not zoom, scroll or select', view.scale === 1 && view.x === 0 && view.y === 0 && view.selected === '', JSON.stringify(view))
  // Keyboard presses on the same page, to compare how long each kind of input waits.
  for (const key of ['KeyD', 'KeyF', 'KeyJ', 'KeyK', 'KeyD', 'KeyF']) await page.keyboard.press(key)

  // Play the song with touches, timed from Node against the page's song clock.
  const hash = await page.evaluate(async (id) => {
    const cfg = await (await fetch('/api/config')).json()
    const reply = await fetch(new URL(cfg.chain.rpcUrl, location.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: cfg.chain.levels, data: `0x5f7a1c53${id.toString(16).padStart(64, '0')}` }, 'latest'] }),
    })
    return (await reply.json()).result
  }, LEVEL)
  const map = await (await fetch(`${WEB}/api/levels/${hash}/beatmap.json`)).json()
  const notes = map.notes.filter((_, index) => index % 5 !== 4)
  // What the real touches above waited before reaching the game. Headless Chromium draws in
  // software and hands touches over about three frames late, so this says little about a phone.
  const measured = (await input()).delays
  // The song itself is played with touch-type pointer events made inside the page: they go
  // through the game's touch handling with exact timing, which this browser's own touch
  // pipeline cannot deliver (see above).
  await page.evaluate(
    ({ plan, xs, y }) => {
      const stage = document.querySelector('.play-stage')
      let next = 0
      const timer = setInterval(() => {
        const songNow = window.__beatmintSongNow
        if (!songNow || next >= plan.length) return clearInterval(timer)
        const now = songNow()
        while (next < plan.length && plan[next].tMs <= now) {
          const lane = plan[next++].lane
          stage.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 50 + lane, clientX: xs[lane], clientY: y, bubbles: true, cancelable: true }))
        }
      }, 2)
    },
    { plan: notes, xs: [0, 1, 2, 3].map(laneX), y },
  )
  await page.locator('.result .submit').waitFor({ timeout: 60_000 })
  const touchDelay = stats(measured.touch)
  const keyDelay = stats(measured.key)
  console.log(`      touch → game delay in this headless browser: median ${touchDelay.median.toFixed(0)} ms, max ${touchDelay.max.toFixed(0)} ms over ${touchDelay.n} touches · keyboard median ${keyDelay.median.toFixed(1)} ms over ${keyDelay.n} (not representative of a phone)`)
  const score = Number(await page.locator('.result .score').first().textContent())
  const tally = (await page.locator('.tally').innerText()).replace(/\n/g, ' ')
  check('the touch run hit most notes on time', score > 50000, `score ${score}`)
  console.log(`      touch run: score ${score} · ${tally}`)

  // Nothing is tapped after the run: the guest's score goes up by itself through the relayer.
  check('the phone has no submit button to tap', (await page.locator('button', { hasText: 'ส่งคะแนนขึ้น chain' }).count()) === 0)
  await page.locator('[data-testid=auto-submit][data-state=sent]').waitFor({ timeout: 30_000 })
  check('the guest\'s score was sent from the phone through the relayer without a tap', (await page.locator('[data-testid=auto-submit]').innerText()).includes('ส่งคะแนนแล้ว'))
  if (bossMode) {
    const raidAfter = await (await fetch(`${WEB}/api/raid/${LEVEL}`)).json()
    check('the run took hit points off the shared boss (/api/raid), with no tap', raidAfter.plays === raidBefore.plays + 1 && (raidAfter.hp < raidBefore.hp || raidBefore.defeated), `hp ${raidBefore.hp} → ${raidAfter.hp}`)
    await hostPage.waitForFunction((hp) => Number(document.querySelector('[data-testid=host-raid-hp]')?.textContent.replace(/[^0-9/]/g, '').split('/')[0]) === hp, raidAfter.hp, { timeout: 3000 })
    check('the host screen showed the new hit points within a second or so, without a reload', true)
    const top = await hostPage.locator('[data-testid=host-raid-top] li').allTextContents()
    check('the host screen lists the top damage', top.length >= 1 && top.length <= 5 && top.some((row) => row.replaceAll(',', '').includes(String(raidAfter.top[0].damage))), top.join(' | '))
    for (const size of [{ width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
      await hostPage.setViewportSize(size)
      await hostPage.waitForTimeout(300)
      const wide = await hostPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      check(`the host screen fits ${size.width}x${size.height} without sideways scrolling`, wide <= 0, `${wide}px too wide`)
      await hostPage.screenshot({ path: `../docs/screenshots/raid-host-${size.width}x${size.height}.png` })
    }
    await hostPage.setViewportSize({ width: 1280, height: 720 })
  }

  await hostPage.locator('.host-ranks li', { hasText: String(score) }).waitFor({ timeout: 6000 })
  check('the host leaderboard showed the new score within a few seconds, without a reload', (await hostPage.locator('.host-ranks li').count()) === rowsBefore + 1)
  if (rowsBefore === 0) {
    // The round was empty, so this guest is the new number one: the room is told, once.
    const announced = await hostPage.locator('[data-testid=host-announce]').textContent({ timeout: 6000 })
    check('the host screen announces the new number one in one short line', announced.trim().length > 5 && announced.length < 60, announced)
  }
  const sound = hostPage.locator('[data-testid=host-sound]')
  check('the announcement is silent until the host turns sound on', (await sound.getAttribute('aria-pressed')) === 'false')
  await sound.click()
  check('one click turns the announcer on', (await sound.getAttribute('aria-pressed')) === 'true')
  const playsAfter = parseInt(await hostPage.locator('[data-testid=host-plays]').textContent(), 10)
  check('the host play counter went up by one', playsAfter === playsBefore + 1, `${playsBefore} → ${playsAfter}`)
  // A reload of the phone sends nothing again: the run counted once, on chain and on the boss.
  const raidSent = bossMode ? await (await fetch(`${WEB}/api/raid/${LEVEL}`)).json() : null
  await page.reload()
  await page.locator('[data-testid=calibrate-link]').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(3000)
  const rowsReloaded = await hostPage.locator('.host-ranks li').count()
  const raidReloaded = bossMode ? await (await fetch(`${WEB}/api/raid/${LEVEL}`)).json() : null
  check('a reload of the phone sends nothing again', rowsReloaded === rowsBefore + 1 && (!bossMode || (raidReloaded.plays === raidSent.plays && raidReloaded.damage === raidSent.damage)) && (await page.locator('[data-testid=auto-submit]').count()) === 0, `${rowsReloaded} rows · ${JSON.stringify(raidReloaded && { plays: raidReloaded.plays, damage: raidReloaded.damage })}`)
  check('no uncaught errors in the pages', pageErrors.length === 0, pageErrors.join(' | '))

  console.log(`\nMOBILE E2E PASSED: ${steps.length} checks`)
} catch (error) {
  console.error(`\n${error.message}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const open of context.pages()) {
      await open.screenshot({ path: `e2e/failure-mobile-${index}.png` }).catch(() => {})
      console.error(`page ${index} text:`, (await open.locator('body').innerText().catch(() => '')).slice(0, 400).replace(/\n+/g, ' | '))
    }
  }
  process.exitCode = 1
} finally {
  await browser.close()
}
