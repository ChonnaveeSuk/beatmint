// Boss Rush on a local chain, from the host screen to the last form:
//   the host makes a level (the server mints it); its boss has three forms, built in here
//   because the stand-in AI has no language model (as when the model fails);
//   guests wear each form down through the API (the server replays every run), the host
//   closes each round with "ปิดรอบ + บอสใหม่" (the server's wallet sends closeRound), and
//   the next form comes in: BOSS 2/3 with ×1.5 the hit points, BOSS 3/3 with ×2, saying its
//   opening line; when the last form falls the host screen shows ALL BOSSES DEFEATED with
//   the damage over all three forms for about ten seconds; the next round is the first form;
//   the same bot on a phone in the first form and in the last gets the same score, counts,
//   hits and input log, press for press;
//   a level stored before there were forms still works, with the built-in later forms.
// Run by `just e2e-boss` (BOSS_MODE=1, BOSS_TIERS=3, RAID_PARTY_SIZE=4) after flow.mjs, which
// leaves level 1 behind. Pictures go to docs/qa/rush/.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { createPublicClient, http, keccak256, parseAbi, parseAbiItem } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const SERVER = process.env.E2E_SERVER_URL ?? 'http://localhost:8787'
const RPC = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8545'
const DATA = new URL('../../data/anvil/', import.meta.url).pathname
const DIR = new URL('../../docs/qa/rush/', import.meta.url).pathname
await mkdir(DIR, { recursive: true })

const HOST = { viewport: { width: 1920, height: 1080 } }
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }

const steps = []
function check(name, condition, detail = '') {
  steps.push(name)
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

async function rpc(method, params = []) {
  const response = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const body = await response.json()
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`)
  return body.result
}

const post = async (path, body) => {
  const response = await fetch(`${SERVER}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${path}: ${response.status} ${reply.error ?? ''} ${reply.message ?? ''}`)
  return reply
}
const raidOf = async (levelId) => (await fetch(`${SERVER}/api/raid/${levelId}`)).json()

const config = (await (await fetch(`${SERVER}/api/config`)).json()).chain
const client = createPublicClient({ transport: http(RPC) })
const vault = { address: config.vault, abi: parseAbi(['function playNonces(address) view returns (uint256)', 'function currentRound(uint256) view returns (uint256)']) }
const levels = { address: config.levels, abi: parseAbi(['function beatmapHashOf(uint256) view returns (bytes32)']) }
const domain = { name: 'BeatMint', version: '1', chainId: config.chainId, verifyingContract: config.vault }

/** A run by a player with good hands: every note, within about ±15 ms; the same seed, the same run. */
function humanLog(beatmap, seed) {
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
  return beatmap.notes.map((note) => ({ tMs: Math.max(0, note.tMs + Math.round((random() + random() + random() - 1.5) * 20)), lane: note.lane })).sort((a, b) => a.tMs - b.tMs)
}

/** A guest pays for a play of the level through the relayer, joins the raid and has `inputLog` scored. */
async function guestPlay(guest, levelId, inputLog) {
  const deadline = (await client.getBlock()).timestamp + 600n
  if (!guest.ready) {
    const permit = await guest.account.signTypedData({
      domain: { name: 'Mock USDT', version: '1', chainId: config.chainId, verifyingContract: config.usdt },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: guest.account.address, spender: config.vault, value: 2n ** 256n - 1n, nonce: 0n, deadline },
    })
    await post('/api/guest/setup', { player: guest.account.address, permit: { deadline: Number(deadline), v: parseInt(permit.slice(130), 16), r: `0x${permit.slice(2, 66)}`, s: `0x${permit.slice(66, 130)}` } })
    guest.ready = true
  }
  const nonce = await client.readContract({ ...vault, functionName: 'playNonces', args: [guest.account.address] })
  const signature = await guest.account.signTypedData({
    domain,
    types: { Play: [{ name: 'player', type: 'address' }, { name: 'levelId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Play',
    message: { player: guest.account.address, levelId: BigInt(levelId), nonce, deadline },
  })
  const { playId } = await post('/api/guest/play', { player: guest.account.address, levelId, deadline: Number(deadline), signature })
  await post('/api/raid/join', { playId })
  // Packed the same way as web/src/chain/claim.ts.
  const packed = new Uint8Array(inputLog.length * 5)
  const view = new DataView(packed.buffer)
  inputLog.forEach((event, at) => (view.setInt32(at * 5, event.tMs), view.setUint8(at * 5 + 4, event.lane)))
  const playerSignature = await guest.account.signTypedData({
    domain,
    types: { ScoreClaim: [{ name: 'playId', type: 'uint256' }, { name: 'levelId', type: 'uint256' }, { name: 'logHash', type: 'bytes32' }] },
    primaryType: 'ScoreClaim',
    message: { playId: BigInt(playId), levelId: BigInt(levelId), logHash: keccak256(packed) },
  })
  const ticket = await post('/api/scores', { playId, levelId, player: guest.account.address, inputLog, playerSignature, auto: false, debug: false })
  return { playId, ticket }
}

const newGuest = () => ({ account: privateKeyToAccount(generatePrivateKey()), ready: false })

/** A picture of the whole projector screen from the top, where the boss is. */
async function hostShot(page, name) {
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${DIR}${name}-1920x1080.png` })
}

/**
 * The same bot as juice.mjs: about ±25 ms of spread, every 11th note left alone, a stray tap
 * after every 23rd, each press handed to the game 400 ms ahead with the song time it is for,
 * so the run depends on the input alone and not on how busy the page was.
 */
async function startBot(page) {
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

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const pageErrors = []

/** A guest on a phone pays for a play of the level in the browser and the bot plays it. */
async function phoneRun(levelId, label) {
  const context = await browser.newContext(PHONE)
  await context.addInitScript(() => localStorage.setItem('beatmint.settings.v1', JSON.stringify({ calibrateAsked: true, sfx: false, voice: false })))
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(`phone ${label}: ${error}`))
  await page.goto(`${WEB}/#/level/${levelId}`)
  await page.locator('.guest-tag').waitFor({ timeout: 15_000 })
  await page.locator('[data-testid=calibrate-link]').waitFor({ timeout: 30_000 })
  await page.locator('button', { hasText: 'PAY TO PLAY' }).tap()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function' && typeof window.__beatmintPress === 'function', null, { timeout: 60_000 })
  const presses = await startBot(page)
  const shown = {
    tier: (await page.locator('[data-testid=boss-tier]').textContent()).trim(),
    name: (await page.locator('[data-testid=boss-name]').textContent()).trim(),
    form: await page.locator('[data-testid=boss] [data-testid=boss-sprite]').getAttribute('data-form'),
    hp: (await page.locator('[data-testid=boss-hp]').textContent()).replaceAll(',', ''),
    opening: await page.locator('[data-testid=boss-say]').textContent(),
  }
  await page.waitForTimeout(2500)
  await page.screenshot({ path: `${DIR}phone-${label}-390x844.png` })
  while (!(await page.evaluate(() => !!window.__beatmintResult))) await page.waitForTimeout(100)
  const result = await page.evaluate(() => JSON.parse(JSON.stringify(window.__beatmintResult)))
  // The guest's run goes up by itself; the page stays open until it has.
  await page.locator('[data-testid=auto-submit][data-state=sent]').waitFor({ timeout: 30_000 })
  await context.close()
  return { shown, presses, result }
}

try {
  const features = await (await fetch(`${WEB}/api/config`)).json()
  check('the server runs boss mode, with a key of its own for the host', features.bossMode === true && /^0x[0-9a-fA-F]{40}$/.test(config.hostMinter ?? ''))

  // ---- a level from the host screen
  const host = await (await browser.newContext(HOST)).newPage()
  host.on('pageerror', (error) => pageErrors.push(`host: ${error}`))
  await host.goto(`${WEB}/#/host`)
  const gate = host.locator('[data-testid=host-passcode]')
  await gate.waitFor({ timeout: 20_000 })
  await gate.fill(process.env.HOST_PASSCODE ?? '')
  await host.locator('[data-testid=host-passcode-go]').click()
  await host.locator('[data-testid=host-forge]').waitFor({ timeout: 20_000 })
  await host.locator('[data-testid=host-prompt]').fill('ร็อกกีตาร์หนัก ๆ boss rush')
  await host.waitForFunction(() => !document.querySelector('[data-testid=host-forge-go]')?.disabled, null, { timeout: 15_000 })
  await host.locator('[data-testid=host-forge-go]').click()
  await host.waitForURL(/#\/host\/\d+$/, { timeout: 120_000 })
  const levelId = Number(/#\/host\/(\d+)$/.exec(host.url())[1])
  const raidBox = host.locator('[data-testid=host-raid]')
  await raidBox.waitFor({ timeout: 15_000 })
  check('the host made a level and the screen switched to it', levelId > 1, host.url())

  const first = await raidOf(levelId)
  const [base, angry, last] = [first.boss, first.boss.forms?.[0], first.boss.forms?.[1]]
  check('the rush has three forms and starts with the first', first.tiers === 3 && first.tier === 1 && first.form === 1 && first.round === 0, JSON.stringify({ tiers: first.tiers, tier: first.tier, form: first.form, round: first.round }))
  check('with no language model (the stand-in AI) every form is a built-in one, one story by name', base.fallback === true && angry?.fallback === true && last?.fallback === true && angry.name === `${base.name} ร่างคลั่ง` && last.name === `${base.name} ร่างสุดท้าย`, `${base.name} / ${angry?.name} / ${last?.name}`)
  check('the built-in boss suits the music asked for (rock)', ['จอมริฟฟ์สายขาด', 'ราชาแอมป์ระเบิด'].includes(base.name), base.name)
  const tierText = () => host.locator('[data-testid=host-raid-tier]').textContent()
  const hostHp = async () => (await host.locator('[data-testid=host-raid-hp]').textContent()).replace(/[^0-9/]/g, '').split('/').map(Number)
  check('the host screen shows BOSS 1/3 and the first form', (await tierText()).trim() === 'BOSS 1/3' && (await host.locator('[data-testid=host-raid-name]').textContent()).trim() === base.name && (await raidBox.getAttribute('data-form')) === '1')
  const hp1 = first.maxHp
  check('at full hit points', (await hostHp()).join('/') === `${hp1}/${hp1}`, (await hostHp()).join('/'))
  await hostShot(host, 'host-round-0-form-1')

  const hash = await client.readContract({ ...levels, functionName: 'beatmapHashOf', args: [BigInt(levelId)] })
  const beatmap = await (await fetch(`${SERVER}/api/levels/${hash}/beatmap.json`)).json()
  // One guest plays every form with the very same run; the rest just bring each form down.
  const veteran = newGuest()
  const veteranLog = humanLog(beatmap, 4242)
  const veteranRuns = []

  // ---- the first form, also fought on a phone
  const phoneFirst = await phoneRun(levelId, 'form-1')
  check('the phone shows BOSS 1/3, the first form and its hit points', phoneFirst.shown.tier === 'BOSS 1/3' && phoneFirst.shown.name === base.name && phoneFirst.shown.form === '1' && phoneFirst.shown.hp.endsWith(`/ ${hp1}`), JSON.stringify(phoneFirst.shown))

  /** Guests play until this round's form is down; returns this round's raid as it ended. */
  async function bringDown(label) {
    veteranRuns.push(await guestPlay(veteran, levelId, veteranLog))
    let raid = await raidOf(levelId)
    let plays = 1
    while (!raid.defeated) {
      if (plays++ > 40) throw new Error(`${label}: still standing after 40 plays (${raid.hp} of ${raid.maxHp})`)
      await guestPlay(newGuest(), levelId, humanLog(beatmap, 1000 + plays * 7919 + raid.round))
      raid = await raidOf(levelId)
    }
    console.log(`      ${label}: down after ${plays} plays, ${raid.damage} of ${raid.maxHp}`)
    return raid
  }

  /** The host closes the round from the projector screen; the next form comes in. */
  async function closeFromHost(round) {
    // A round can be closed a minute after it started: move the local chain's clock on.
    await rpc('evm_increaseTime', [3600])
    await rpc('evm_mine')
    const button = host.locator('[data-testid=host-close-round]')
    await host.waitForFunction(() => {
      const button = document.querySelector('[data-testid=host-close-round]')
      return button && !button.disabled
    }, null, { timeout: 30_000 })
    check(`round ${round}: the host closes it with "${(await button.textContent()).trim()}"`, (await button.textContent()).includes('บอสใหม่'))
    await button.click()
    await host.waitForFunction((next) => Number(document.querySelector('[data-testid=host-raid]')?.dataset.round) === next, round, { timeout: 30_000 })
    const onChain = await client.readContract({ ...vault, functionName: 'currentRound', args: [BigInt(levelId)] })
    const [closed] = (await client.getLogs({ address: config.vault, event: parseAbiItem('event RoundClosed(uint256 indexed levelId, uint256 indexed round, address indexed winner, uint256 prize)'), args: { levelId: BigInt(levelId), round: BigInt(round - 1) }, fromBlock: 0n })).slice(-1)
    const sender = closed && (await client.getTransaction({ hash: closed.transactionHash })).from
    check(`round ${round - 1} was closed on chain by the server's own wallet`, Number(onChain) === round && sender?.toLowerCase() === config.hostMinter.toLowerCase(), `${onChain} ${sender}`)
  }

  /** The form that comes in after a close: its tier, name, hit points and opening line. */
  async function formArrived(round, tier, form, boss, maxHp) {
    await host.waitForFunction((form) => document.querySelector('[data-testid=host-raid]')?.dataset.form === String(form), form, { timeout: 15_000 })
    const raid = await raidOf(levelId)
    check(`round ${round} is BOSS ${tier}/3: the server says so`, raid.tier === tier && raid.form === form && raid.maxHp === maxHp && raid.hp === maxHp && raid.damage === 0, JSON.stringify({ tier: raid.tier, form: raid.form, maxHp: raid.maxHp, hp: raid.hp }))
    check(`and the host screen shows BOSS ${tier}/3, ${boss.name}, at full hit points`, (await tierText()).trim() === `BOSS ${tier}/3` && (await host.locator('[data-testid=host-raid-name]').textContent()).trim() === boss.name && (await hostHp()).join('/') === `${maxHp}/${maxHp}`, `${await tierText()} ${(await hostHp()).join('/')}`)
    const say = host.locator('[data-testid=host-raid-say]')
    await say.waitFor({ timeout: 5000 })
    check('the new form says its own opening line as it appears, before anyone joins', (await say.getAttribute('data-line')) === 'opening' && (await say.textContent()).includes(boss.lines.opening) && raid.players === 0, await say.textContent())
    await hostShot(host, `host-round-${round}-form-${form}`)
    return raid
  }

  const down1 = await bringDown('form 1')
  await host.waitForFunction(() => !!document.querySelector('.host-raid-down'), null, { timeout: 15_000 })
  check('the first form falls: K.O. on the host screen, and no rush banner yet', (await host.locator('.host-raid-ko').count()) === 1 && (await host.locator('[data-testid=host-rush-done]').count()) === 0)
  await closeFromHost(1)
  await formArrived(1, 2, 2, angry, hp1 * 1.5)
  check('the angry form has ×1.5 the hit points of the first', (await raidOf(levelId)).maxHp * 2 === hp1 * 3)
  const down2 = await bringDown('form 2')
  await closeFromHost(2)
  await formArrived(2, 3, 3, last, hp1 * 2)

  // ---- the last form, also fought on a phone with the very same bot as the first
  const phoneLast = await phoneRun(levelId, 'form-3')
  check('the phone shows BOSS 3/3, the last form, grown, with ×2 the hit points', phoneLast.shown.tier === 'BOSS 3/3' && phoneLast.shown.name === last.name && phoneLast.shown.form === '3' && phoneLast.shown.hp.endsWith(`/ ${hp1 * 2}`), JSON.stringify(phoneLast.shown))
  check('and the last form opens with its own line', phoneLast.shown.opening.includes(last.lines.opening), phoneLast.shown.opening)
  const [a, b] = [phoneFirst.result, phoneLast.result]
  check('the bot hit and missed on the phone', a.summary.perfect > 0 && a.summary.miss > 0, JSON.stringify(a.summary))
  check('every press is in the input log, in both forms', a.inputLog.length === phoneFirst.presses && b.inputLog.length === phoneLast.presses, `${a.inputLog.length}/${phoneFirst.presses} ${b.inputLog.length}/${phoneLast.presses}`)
  check('first form and last form: the same score and every count', JSON.stringify(a.summary) === JSON.stringify(b.summary), `${JSON.stringify(a.summary)} vs ${JSON.stringify(b.summary)}`)
  check('the same input log, press for press', JSON.stringify(a.inputLog) === JSON.stringify(b.inputLog))
  check('every hit judged the same', JSON.stringify(a.hits) === JSON.stringify(b.hits))
  check('the same damage to the boss; only its hit points differ', a.boss.own > 0 && a.boss.own === b.boss.own && b.boss.maxHp === a.boss.maxHp * 2, JSON.stringify({ first: a.boss, last: b.boss }))

  const down3 = await bringDown('form 3')
  const banner = host.locator('[data-testid=host-rush-done]')
  await banner.waitFor({ timeout: 15_000 })
  const shownAt = Date.now()
  check('the last form falls: ALL BOSSES DEFEATED on the host screen', (await banner.textContent()).includes('ALL BOSSES DEFEATED'))
  // Once its 0.4 s entrance is over.
  await host.waitForTimeout(600)
  await hostShot(host, 'host-all-defeated')
  const rows = await host.locator('[data-testid=host-rush-top] li').evaluateAll((items) => items.map((item) => ({ player: item.dataset.player, damage: Number(item.dataset.damage) })))
  check('with the top five damage over all three forms, as the server added them up', rows.length >= 1 && rows.length <= 5 && JSON.stringify(rows) === JSON.stringify(down3.rush.map(({ player, damage }) => ({ player, damage }))), `${JSON.stringify(rows)} vs ${JSON.stringify(down3.rush)}`)
  // The veteran played each form once with the same run: the same score each time, the same
  // damage each time, and the rush total is exactly the three added up.
  const veteranScores = veteranRuns.map((run) => run.ticket.score)
  check("the veteran's same run scored the same in every form", veteranScores.length === 3 && veteranScores.every((score) => score === veteranScores[0]), veteranScores.join(' '))
  const own = (raid) => raid.top.find((fighter) => fighter.player === veteran.account.address.toLowerCase())?.damage
  const perForm = [own(down1), own(down2), own(down3)]
  const total = down3.rush.find((fighter) => fighter.player === veteran.account.address.toLowerCase())?.damage
  check("and did the same damage in every form, which the rush adds up", perForm.every((damage) => damage === perForm[0] && damage > 0) && total === perForm[0] * 3, `${perForm.join(' + ')} = ${total}`)
  await host.waitForFunction(() => !document.querySelector('[data-testid=host-rush-done]'), null, { timeout: 15_000 })
  const shownFor = Date.now() - shownAt
  check('the banner goes after about ten seconds', shownFor > 8000 && shownFor < 14_000, `${shownFor} ms`)

  // ---- round again: the first form
  await closeFromHost(3)
  await formArrived(3, 1, 1, base, hp1)

  // ---- a level stored before there were forms: level 1, its boss written without them
  const oldHash = await client.readContract({ ...levels, functionName: 'beatmapHashOf', args: [1n] })
  const metaPath = `${DATA}levels/${oldHash}/meta.json`
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  const oldBoss = { name: meta.boss?.name ?? 'เจ้าบีตรุ่นเก่า', personality: meta.boss?.personality ?? 'ขี้แกล้ง', lines: meta.boss?.lines ?? { opening: 'มาเลย ลองดูสิ', half: 'โอ๊ย เหลือครึ่งแล้ว', victory: 'ข้าชนะ ไว้มาใหม่', defeat: 'ยอมแล้ว เก่งมาก' }, fallback: false, voiced: [] }
  await writeFile(metaPath, JSON.stringify({ ...meta, boss: oldBoss }))
  const old = await raidOf(1)
  check('a level without later forms gets the built-in ones', old.boss?.name === oldBoss.name && old.boss.forms?.length === 2 && old.boss.forms.every((form) => form.fallback === true && form.name.startsWith(oldBoss.name)), JSON.stringify(old.boss?.forms?.map((form) => form.name)))
  await host.goto(`${WEB}/#/host/1`)
  await raidBox.waitFor({ timeout: 15_000 })
  const shownName = (await host.locator('[data-testid=host-raid-name]').textContent()).trim()
  const expected = old.form === 1 ? old.boss.name : old.boss.forms[old.form - 2].name
  check(`and its host screen shows BOSS ${old.tier}/3 and that form`, (await tierText()).trim() === `BOSS ${old.tier}/3` && shownName === expected, `${await tierText()} ${shownName}`)

  check('no uncaught errors in the pages', pageErrors.length === 0, pageErrors.join(' | '))
  await writeFile(`${DIR}rush.json`, `${JSON.stringify({ levelId, hitPoints: [hp1, hp1 * 1.5, hp1 * 2], forms: [base.name, angry.name, last.name], plays: [down1.plays, down2.plays, down3.plays], rush: down3.rush, phone: { score: a.summary.score, presses: a.inputLog.length } }, null, 2)}\n`)
  console.log(`\nBOSS RUSH E2E PASSED: ${steps.length} checks`)
} catch (error) {
  console.error(`\n${error.message}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const open of context.pages()) {
      await open.screenshot({ path: `e2e/failure-rush-${index}.png` }).catch(() => {})
      console.error(`page ${index} text:`, (await open.locator('body').innerText().catch(() => '')).slice(0, 600).replace(/\n+/g, ' | '))
    }
  }
  if (pageErrors.length) console.error(`page errors: ${pageErrors.join(' | ')}`)
  process.exitCode = 1
} finally {
  await browser.close()
}
