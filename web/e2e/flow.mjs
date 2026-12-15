// End-to-end walk through the whole product on a local chain:
//   prompt → song → mint → a guest with no wallet pays and plays through the relayer →
//   a wallet player pays and plays → scores → close round → claim → withdraw
// Run with `just e2e`, which starts anvil, the server and the web app first.
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { createPublicClient, http, parseAbi } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const RPC = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8545'
const CREATOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const PLAYER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const EXPECT_TX_TYPE = process.env.TX_TYPE === 'legacy' ? '0x0' : '0x2'
const PROMPT = 'synthwave night drive fast'
// The wallet bot skips every n-th note. 11 by default; 2 makes the guest win, to walk that path.
const WALLET_SKIP = Number(process.env.E2E_WALLET_SKIP ?? 11)
const BOARD_ABI = parseAbi(['struct Entry { address player; uint256 score; }', 'function leaderboard(uint256 levelId, uint256 round) view returns (Entry[])'])
const chainClient = createPublicClient({ transport: http(RPC) })

/** Set from /api/config: whether this server runs with BOSS_MODE=1. */
let bossMode = false
const steps = []
function check(name, condition, detail = '') {
  steps.push(name)
  if (!condition) throw new Error(`FAILED: ${name}${detail ? ` (${detail})` : ''}`)
  console.log(`  ok  ${name}`)
}

async function rpc(method, params = []) {
  const response = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = await response.json()
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`)
  return body.result
}

async function usdtBalance(usdt, account) {
  const data = `0x70a08231${account.slice(2).toLowerCase().padStart(64, '0')}`
  return BigInt(await rpc('eth_call', [{ to: usdt, data }, 'latest']))
}

/** Half a second of a 660 Hz tone as a WAV file: something the browser can decode and play. */
function beep() {
  const rate = 22050
  const samples = rate / 2
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + samples * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 660 * i) / rate) * 6000), 44 + i * 2)
  return wav
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const page = await browser.newPage()
const pageErrors = []
const watch = (target, who) => target.on('pageerror', (error) => pageErrors.push(`${who}: ${error}`))
watch(page, 'wallet page')

const button = (on, text) => on.locator('button', { hasText: text }).first()
const txDone = (on, scope, label) => on.locator(`${scope} [data-tx=success]`, { hasText: label }).waitFor({ timeout: 30_000 })
const switchAccount = async (address) => {
  await page.locator('select[aria-label=account]').selectOption(address)
  await page.waitForTimeout(500)
}

/**
 * A stand-in player: presses each note with a human-like spread and skips every
 * `skipEvery`-th one. Returns the score shown on the result screen.
 */
/**
 * A browser that has never played is offered calibration before its first run. Skips the
 * offer when it comes; returns whether it came.
 */
async function skipOffer(on) {
  await on.waitForFunction(() => typeof window.__beatmintSongNow === 'function' || document.querySelector('.offer'), null, { timeout: 30_000 })
  if (!(await on.locator('.offer').count())) return false
  await button(on, 'ข้าม').click()
  return true
}

async function playRun(on, beatmapHash, skipEvery) {
  await on.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
  // The boss is there exactly when the server was started with BOSS_MODE=1.
  check(`the play screen ${bossMode ? 'has a' : 'has no'} boss`, ((await on.locator('[data-testid=boss]').count()) > 0) === bossMode)
  if (bossMode) {
    // The level was made from a synthwave prompt with the stand-in AI: its boss is the
    // server's built-in one for electronic music, kept in the level's metadata.
    const bossName = (await on.locator('[data-testid=boss-name]').textContent()).trim()
    check("the boss is the level's own, from its metadata", ['ดีเจเบสล้นลำโพง', 'เจ้าซินธ์ไฟกะพริบ'].includes(bossName), bossName)
    const said = on.locator('[data-testid=boss-say]')
    check('the boss opens the fight with a line', (await said.getAttribute('data-line')) === 'opening' && (await said.textContent()).includes('เบส'), await said.textContent())
  }
  if (process.env.E2E_SHOT_DIR) {
    await on.waitForFunction(() => window.__beatmintSongNow() > -1500, null, { timeout: 30_000 })
    await on.screenshot({ path: `${process.env.E2E_SHOT_DIR}/countdown-${skipEvery}.png` })
  }
  await on.evaluate(
    async ({ beatmapHash, skipEvery }) => {
      const map = await (await fetch(`/api/levels/${beatmapHash}/beatmap.json`)).json()
      const codes = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
      let seed = 777 + skipEvery
      const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
      const plan = map.notes
        .map((note) => ({ at: note.tMs + Math.round((random() + random() + random() - 1.5) * 40) - 20, lane: note.lane }))
        .filter((_, index) => index % skipEvery !== skipEvery - 1)
        .sort((a, b) => a.at - b.at)
      let next = 0
      const timer = setInterval(() => {
        const songNow = window.__beatmintSongNow
        if (!songNow) return clearInterval(timer)
        const now = songNow()
        while (next < plan.length && plan[next].at <= now) {
          window.dispatchEvent(new KeyboardEvent('keydown', { code: codes[plan[next].lane], bubbles: true }))
          next++
        }
      }, 2)
    },
    { beatmapHash, skipEvery },
  )
  // The result screen, with its leaderboard panel (a button for a wallet, a guest's run sent by itself).
  await on.locator('.result .submit').waitFor({ timeout: 90_000 })
  return Number(await on.locator('.result .score').first().textContent())
}

/** A guest's run goes up by itself through the relayer: nothing is pressed. */
async function autoSubmitted(on, failsFirst = false) {
  check('a guest has no submit button to press: the run is sent by itself', (await button(on, 'ส่งคะแนนขึ้น chain').count()) === 0)
  const status = on.locator('[data-testid=auto-submit]')
  if (failsFirst) {
    await on.locator('[data-testid=auto-submit][data-state=failed]').waitFor({ timeout: 30_000 })
    check('a send that fails says so, with a button to try again', (await status.innerText()).includes('ส่งคะแนนไม่ได้') && (await on.locator('[data-testid=auto-submit-retry]').isVisible()), await status.innerText())
    await on.locator('[data-testid=auto-submit-retry]').click()
  }
  await on.locator('[data-testid=auto-submit][data-state=sent]').waitFor({ timeout: 30_000 })
  check('and the result screen says it was sent', (await status.innerText()).includes('ส่งคะแนนแล้ว'), await status.innerText())
  return Number((await on.locator('[data-testid=signed-score]').textContent()).replace(/\D/g, ''))
}

async function submitScore(on) {
  await button(on, 'ส่งคะแนนขึ้น chain').click()
  await txDone(on, '.submit', 'ส่งคะแนน')
  return Number((await on.locator('[data-testid=signed-score]').textContent()).replace(/\D/g, ''))
}

try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  check('server reports the local chain', config.chain?.chainId === 31337, JSON.stringify(config.chain))
  check('server makes songs in mock mode', config.ai === 'mock', String(config.ai))
  bossMode = config.bossMode === true
  const { usdt, vault, levels, relayer } = config.chain
  check('server has a relayer for guests', /^0x[0-9a-f]{40}$/i.test(relayer ?? ''), String(relayer))
  const before = { creator: await usdtBalance(usdt, CREATOR), player: await usdtBalance(usdt, PLAYER), vault: await usdtBalance(usdt, vault) }
  const firstBlock = Number(await rpc('eth_blockNumber'))

  await page.goto(WEB)
  // A debug-mode run cannot be submitted; make sure a previous session did not leave it on.
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  // ---- creator: prompt → song → mint
  await page.locator('.guest-tag').waitFor()
  check('a visitor starts as a guest without doing anything', true)
  await page.locator('textarea[aria-label=prompt]').fill(PROMPT)
  await page.locator('.hero-prompt button[type=submit]').click()
  await page.locator('[data-stage=planning] .forge-active', { hasText: 'ตีความ prompt' }).waitFor({ timeout: 10_000 })
  const composing = page.locator('[data-stage=composing]')
  await composing.locator('.forge-active', { hasText: 'แต่งเพลง' }).waitFor({ timeout: 10_000 })
  check('each generation stage was shown while it ran', (await composing.locator('.forge-done').count()) === 1)
  const asked = await composing.locator('.forge-prompt [aria-label]').getAttribute('aria-label')
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/forge.png`, fullPage: true })
  check('the rewritten music prompt is shown while composing', asked.includes('BPM') && asked.includes(PROMPT), asked)
  const count = page.locator('[data-testid=preview-count]')
  await count.waitFor({ timeout: 30_000 })
  const total = Number(await count.getAttribute('data-total'))
  const early = Number(await count.locator('b').textContent())
  await page.waitForFunction((all) => document.querySelector('[data-testid=preview-count] b')?.textContent === String(all), total, { timeout: 10_000 })
  check('the notes appear over the waveform a few at a time', total > 30 && early < total, `${early} of ${total} on first look`)
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/ready.png`, fullPage: true })
  check('the last step, mint, is the one waiting', (await page.locator('.forge-steps .forge-active').textContent()).includes('mint'))
  await button(page, 'MINT').waitFor({ timeout: 30_000 })
  check('a guest cannot mint', await button(page, 'MINT').isDisabled())
  await button(page, 'ใช้ wallet ทดสอบ').click()
  await switchAccount(CREATOR)
  await button(page, 'MINT').click()
  await page.locator('.level-page').waitFor({ timeout: 30_000 })
  const levelId = Number(await page.locator('.level-page').getAttribute('data-level'))
  check('creator minted a level', levelId >= 1 && page.url().endsWith(`#/level/${levelId}`))
  const hashCall = `0x5f7a1c53${levelId.toString(16).padStart(64, '0')}` // beatmapHashOf(uint256)
  const hash = await rpc('eth_call', [{ to: levels, data: hashCall }, 'latest'])
  check('level has a beatmap hash on chain', /^0x[0-9a-f]{64}$/.test(hash) && !/^0x0+$/.test(hash), hash)

  // ---- guest: a fresh browser with no wallet, as if a phone had scanned the QR code
  const guestContext = await browser.newContext()
  const guestPage = await guestContext.newPage()
  watch(guestPage, 'guest page')
  await guestPage.goto(`${WEB}/#/level/${levelId}`)
  await guestPage.locator('.guest-tag').waitFor()
  const guest = privateKeyToAccount(await guestPage.evaluate(() => localStorage.getItem('beatmint.guest.key'))).address
  check('guest starts with no gas coin and no USDT', BigInt(await rpc('eth_getBalance', [guest, 'latest'])) === 0n && (await usdtBalance(usdt, guest)) === 0n)
  const relayerGasBefore = BigInt(await rpc('eth_getBalance', [relayer, 'latest']))
  await button(guestPage, 'PAY TO PLAY').click()
  check('a paid play starts at once: nobody in a room playing together is stopped to calibrate', !(await skipOffer(guestPage)))
  // The server here has no voice (MOCK_AI), so the announcer's reply is stood in for: a line
  // with a voice that arrives in time must be played, without holding the result screen up.
  await guestPage.route('**/api/commentary', (route) => route.fulfill({ json: { text: 'จังหวะเริ่มมาแล้ว อีกรอบเดียวติดแน่', audioUrl: '/api/commentary/fair-0/audio', mock: false } }))
  // The voice is held back until the result screen has been looked at, so the order is
  // checked without depending on how fast this machine is.
  let releaseVoice
  const voiceHeld = new Promise((resolve) => (releaseVoice = resolve))
  await guestPage.route('**/api/commentary/fair-0/audio', async (route) => {
    await voiceHeld
    await route.fulfill({ contentType: 'audio/wav', body: beep() })
  })
  // The relayer refuses the guest's first score once (as when it is busy): the result screen
  // must say so and offer to try again; nothing reaches the chain until it does.
  let refuseScore = true
  await guestPage.route('**/api/guest/score', async (route) => {
    if (!refuseScore) return route.continue()
    refuseScore = false
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'relayer_busy', message: 'the relayer is busy, try again' }) })
  })
  const guestShown = await playRun(guestPage, hash, 3)
  check('the result is on screen before the announcer has spoken', (await guestPage.evaluate(() => document.documentElement.dataset.voice)) === undefined)
  releaseVoice()
  await guestPage.locator('[data-testid=commentary]', { hasText: 'จังหวะเริ่มมาแล้ว' }).waitFor({ timeout: 10_000 })
  await guestPage.waitForFunction(() => document.documentElement.dataset.voice !== undefined, null, { timeout: 10_000 })
  check('the announcer\'s voice follows the text and is played', (await guestPage.evaluate(() => document.documentElement.dataset.voice)) === 'played')
  await guestPage.locator('[data-testid=voice-toggle]').click()
  check('the player can mute the announcer, and the choice is kept', await guestPage.evaluate(() => JSON.parse(localStorage.getItem('beatmint.settings.v1')).voice === false))
  check('guest was funded, paid through the relayer and played', guestShown > 0, `score ${guestShown}`)
  check('guest paid one fee out of the 100 USDT from the faucet', (await usdtBalance(usdt, guest)) === 99_000_000n)
  const guestSigned = await autoSubmitted(guestPage, true)
  check('server signed the same score the guest saw', guestSigned === guestShown, `${guestSigned} vs ${guestShown}`)
  check('guest still has no gas coin: the relayer paid', BigInt(await rpc('eth_getBalance', [guest, 'latest'])) === 0n)
  check('relayer spent gas', BigInt(await rpc('eth_getBalance', [relayer, 'latest'])) < relayerGasBefore)
  await button(guestPage, 'กลับไปหน้าด่าน').click()
  const guestRow = await guestPage.locator('.board li.me').innerText()
  check('leaderboard shows the guest with that score', guestRow.includes(String(guestShown)), guestRow.replace(/\n/g, ' '))
  // A second play needs no setup: one relayed transaction.
  await button(guestPage, 'PAY TO PLAY').click()
  await guestPage.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
  check('guest can pay again with a fresh signature', (await usdtBalance(usdt, guest)) === 98_000_000n)

  // ---- wallet player
  await switchAccount(PLAYER)
  const fee = 1_000_000n
  await button(page, 'PAY TO PLAY').click()
  await skipOffer(page)
  await page.locator('.play .side-creator').waitFor({ state: 'attached', timeout: 30_000 })
  const side = await page.evaluate(() => ({
    prompt: document.querySelector('.side-prompt')?.textContent ?? '',
    creator: document.querySelector('.side-creator')?.textContent ?? '',
    wide: document.querySelector('.play')?.classList.contains('play-wide'),
  }))
  check('the play screen names the prompt, the creator and the NFT', side.prompt.includes(PROMPT) && side.creator.includes(`NFT #${levelId}`) && side.creator.toLowerCase().includes(CREATOR.slice(0, 6).toLowerCase()), JSON.stringify(side))
  const shown = await playRun(page, hash, WALLET_SKIP)
  // Which bot scores more depends on how busy this machine is, so nothing below assumes it:
  // the chain's own leaderboard says who leads.
  check('wallet player paid and played', shown > 0, `score ${shown}`)
  const line = await page.locator('[data-testid=commentary]').textContent({ timeout: 10_000 })
  check('the result has a line of commentary naming the level', line.includes(PROMPT), line)
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15_000 }), button(page, 'บันทึกการ์ดผล').click()])
  const cardPath = process.env.E2E_CARD_PATH ?? (await download.path())
  if (process.env.E2E_CARD_PATH) await download.saveAs(cardPath)
  const card = await readFile(cardPath)
  const png = card.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
  check('the result card downloads as a 1080×1350 PNG named after the level', png && card.readUInt32BE(16) === 1080 && card.readUInt32BE(20) === 1350 && download.suggestedFilename() === 'beatmint-synthwave-night-drive-fast.png', download.suggestedFilename())
  const [audioFormat, audioBytes] = (await page.evaluate(() => document.documentElement.dataset.levelAudio ?? '')).split(':')
  check('the paid play downloaded the small Opus copy of the song', audioFormat === 'opus' && Number(audioBytes) > 10_000 && Number(audioBytes) < 600_000, `${audioFormat} ${audioBytes} bytes`)
  const signed = await submitScore(page)
  check('server signed the same score the browser showed', signed === shown, `${signed} vs ${shown}`)

  await button(page, 'กลับไปหน้าด่าน').click()
  await page.locator('.board li').first().waitFor()
  const board = await chainClient.readContract({ address: vault, abi: BOARD_ABI, functionName: 'leaderboard', args: [BigInt(levelId), 0n] })
  const onChain = board.map((entry) => `${entry.player.toLowerCase()}=${entry.score}`)
  const signedScores = { [guest.toLowerCase()]: guestSigned, [PLAYER.toLowerCase()]: signed }
  check(
    'the chain holds exactly the two scores the server signed, best first',
    board.length === 2 && board.every((entry) => Number(entry.score) === signedScores[entry.player.toLowerCase()]) && board[0].score >= board[1].score && board[0].player !== board[1].player,
    onChain.join(' '),
  )
  const rows = await page.locator('.board li').allInnerTexts()
  check(
    'the leaderboard on screen lists the same players and scores in the chain\'s order',
    rows.length === 2 && rows.every((row, index) => row.includes(String(board[index].score)) && row.toLowerCase().includes(board[index].player.slice(0, 6).toLowerCase())),
    `${rows.map((row) => row.replace(/\n/g, ' ')).join(' / ')} vs ${onChain.join(' ')}`,
  )
  const guestWon = board[0].player.toLowerCase() === guest.toLowerCase()
  console.log(`      winner: ${guestWon ? 'guest' : 'wallet player'} (${onChain.join(' ')})`)
  check('player cannot close the round', (await button(page, 'ปิดรอบ').count()) === 0)

  await switchAccount(CREATOR)
  // The round has a minimum age; move the local chain's clock past it.
  await rpc('evm_increaseTime', [3600])
  await rpc('evm_mine')
  await page.reload()
  await button(page, 'ใช้ wallet ทดสอบ').click()
  await switchAccount(CREATOR)
  await button(page, 'ปิดรอบ').click()
  await txDone(page, '.level-page', 'ปิดรอบ')
  check('creator closed the round', true)
  check('creator is not offered the prize', (await button(page, 'รับรางวัล').count()) === 0)

  // The cross-chain mirror. Off by default: nothing of Solana is on the page. With
  // SOLANA_MIRROR=1 just e2e (needs the devnet wallet of `just solana-keygen`, with SOL in it)
  // the mint and the closed round, both sent from this browser's wallet, link to their memos.
  const solscan = page.locator('[data-testid=solana-mirrors] [data-testid=solscan-link]')
  if (process.env.SOLANA_MIRROR === '1') {
    await solscan.nth(1).waitFor({ timeout: 120_000 })
    const links = await solscan.evaluateAll((all) => all.map((a) => a.href))
    console.log(`      solana devnet: ${links.join(' ')}`)
    check('the mint and the closed round link to their memos on Solana devnet', links.length === 2 && links.every((link) => /^https:\/\/solscan\.io\/tx\/[1-9A-HJ-NP-Za-km-z]{64,90}\?cluster=devnet$/.test(link)))
    // SOLANA_SHOT=path keeps a picture of the level page with the links on it. The local chain
    // has no explorer, so there is no KubScan link in it; `<path>-kubscan-layout.png` is the
    // same page told that it has one (as on KUB testnet), to see both links side by side.
    // The KubScan links in that second picture lead nowhere: these are local transactions.
    if (process.env.SOLANA_SHOT) {
      await page.locator('[data-testid=solana-mirrors]').scrollIntoViewIfNeeded()
      await page.screenshot({ path: process.env.SOLANA_SHOT })
      const visitor = await page.context().browser().newContext({ viewport: page.viewportSize() })
      const layout = await visitor.newPage()
      await layout.route('**/api/config', async (route) => {
        const response = await route.fetch()
        const body = await response.json()
        body.chain.explorerUrl = 'https://testnet.kubscan.com'
        await route.fulfill({ response, json: body })
      })
      await layout.goto(`${WEB}/#/level/${levelId}`)
      await layout.locator('[data-testid=solscan-link]').nth(1).waitFor({ timeout: 30_000 })
      await layout.locator('[data-testid=solana-mirrors]').scrollIntoViewIfNeeded()
      await layout.screenshot({ path: process.env.SOLANA_SHOT.replace(/\.png$/, '-kubscan-layout.png') })
      await visitor.close()
    }
  } else {
    check('without SOLANA_MIRROR nothing of Solana is shown', (await page.locator('[data-testid=solana-mirrors]').count()) === 0)
  }

  await switchAccount(PLAYER)
  const guestBeforeClaim = await usdtBalance(usdt, guest)
  await guestPage.goto(`${WEB}/#/level/${levelId}`)
  await guestPage.reload()
  await guestPage.locator('.level-page').waitFor({ timeout: 30_000 })
  const [winnerPage, loserPage] = guestWon ? [guestPage, page] : [page, guestPage]
  await button(winnerPage, 'รับรางวัล').waitFor({ timeout: 30_000 })
  check('only the winner is offered the prize', (await button(loserPage, 'รับรางวัล').count()) === 0)
  await button(winnerPage, 'รับรางวัล').click()
  await txDone(winnerPage, '.level-page', 'รับรางวัล')
  await page.reload()
  await button(page, 'ใช้ wallet ทดสอบ').click()
  await page.locator('[data-testid=last-round]', { hasText: 'รับรางวัลแล้ว' }).waitFor()
  check('winner claimed the prize', true)
  const guestGain = (await usdtBalance(usdt, guest)) - guestBeforeClaim
  await guestContext.close()

  await switchAccount(CREATOR)
  await button(page, 'ผู้สร้าง').click()
  await page.locator('[data-testid=withdrawable]', { hasText: '2.1' }).waitFor()
  await button(page, 'WITHDRAW').click()
  await txDone(page, 'main', 'ถอนรายได้')
  check('creator withdrew earnings', true)

  // Three fees were paid: two by the guest, one by the wallet player.
  const after = { creator: await usdtBalance(usdt, CREATOR), player: await usdtBalance(usdt, PLAYER), vault: await usdtBalance(usdt, vault) }
  const creatorShare = (fee * 7000n) / 10000n
  check('creator gained 70% of three fees', after.creator - before.creator === 3n * creatorShare, `${after.creator - before.creator}`)
  const pool = 3n * (fee - creatorShare)
  check('the winner took the 30% pool of all three fees, the other player nothing', guestGain === (guestWon ? pool : 0n) && after.player - before.player === (guestWon ? 0n : pool) - fee, `guest ${guestGain}, wallet player ${after.player - before.player}`)
  check('nothing is left in the vault', after.vault === before.vault, `${after.vault}`)

  const lastBlock = Number(await rpc('eth_blockNumber'))
  let relayed = 0
  for (let number = firstBlock + 1; number <= lastBlock; number++) {
    const block = await rpc('eth_getBlockByNumber', [`0x${number.toString(16)}`, true])
    for (const tx of block.transactions) {
      const fromRelayer = tx.from.toLowerCase() === relayer.toLowerCase()
      if (fromRelayer) relayed++
      // The relayer always sends legacy transactions; wallets follow TX_TYPE.
      const expected = fromRelayer ? '0x0' : EXPECT_TX_TYPE
      if (tx.type !== expected) throw new Error(`FAILED: transaction ${tx.hash} is type ${tx.type}, expected ${expected}`)
      const offered = BigInt(tx.maxFeePerGas ?? tx.gasPrice)
      const baseFee = BigInt(block.baseFeePerGas ?? 0)
      if (offered < (baseFee * 115n) / 100n) throw new Error(`FAILED: transaction ${tx.hash} offered ${offered}, under 115% of base fee ${baseFee}`)
      if (fromRelayer && ![usdt, vault].includes(tx.to)) throw new Error(`FAILED: relayer sent a transaction to ${tx.to}`)
    }
  }
  check(`wallet transactions were type ${EXPECT_TX_TYPE}, relayed ones legacy, all with head-room over the base fee`, true)
  // Five for the guest who set up, paid, scored and paid again; one more if the guest claims.
  const expectedRelayed = guestWon ? 6 : 5
  check(`the relayer sent exactly ${expectedRelayed} transactions, all to our contracts`, relayed === expectedRelayed, String(relayed))

  // ---- a first-time visitor on the home screen: "play now", the calibration offer, the hint
  const newcomerContext = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const newcomer = await newcomerContext.newPage()
  watch(newcomer, 'newcomer page')
  await newcomer.goto(WEB)
  check('the home screen says what owning a level means', (await newcomer.locator('.hero-chain').textContent()).includes('KUB Chain'))
  await newcomer.locator('.btn-now').click()
  check('a first play from the home screen offers calibration once, and it can be skipped', await skipOffer(newcomer))
  await newcomer.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
  check('no hint while the player has not missed yet', (await newcomer.locator('.play-hint').count()) === 0)
  // Nothing is pressed: the fifth miss in a row brings the hint up.
  const hint = newcomer.locator('.play-hint')
  await hint.waitFor({ timeout: 30_000 })
  const missed = Number(await newcomer.locator('.side-grades .grade-3 dd').textContent())
  check('five misses in a row with nothing hit bring up the hint', (await hint.textContent()).includes('กดตอนโน้ตแตะเส้น') && missed >= 5 && missed <= 6, `${missed} misses`)
  if (process.env.E2E_SHOT_DIR) await newcomer.screenshot({ path: `${process.env.E2E_SHOT_DIR}/hint.png` })
  // The next notes are pressed on time: the player has understood, the hint goes. (Several
  // notes, aimed a little early: this browser draws in software and its timers run late.)
  await newcomer.evaluate(() => {
    const codes = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
    const now = window.__beatmintSongNow()
    const plan = window.__beatmintNotes().filter((note) => note.tMs > now + 150).slice(0, 8)
    let next = 0
    const timer = setInterval(() => {
      const songNow = window.__beatmintSongNow
      if (!songNow || next >= plan.length) return clearInterval(timer)
      while (next < plan.length && plan[next].tMs - 40 <= songNow()) window.dispatchEvent(new KeyboardEvent('keydown', { code: codes[plan[next++].lane] }))
    }, 2)
  })
  await hint.waitFor({ state: 'detached', timeout: 5_000 })
  check('the hint goes away on the first hit', true)
  await newcomer.keyboard.press('Escape')
  await newcomer.locator('.btn-now').click()
  check('the calibration offer is not made a second time', !(await skipOffer(newcomer)))
  await newcomerContext.close()

  check('no uncaught errors in the pages', pageErrors.length === 0, pageErrors.join(' | '))
  console.log(`\nE2E PASSED: ${steps.length} checks`)
} catch (error) {
  console.error(`\n${error.message}`)
  for (const [index, context] of browser.contexts().entries()) {
    for (const open of context.pages()) {
      await open.screenshot({ path: `e2e/failure-${index}.png` }).catch(() => {})
      console.error(`page ${index} text:`, (await open.locator('body').innerText().catch(() => '')).slice(0, 500).replace(/\n+/g, ' | '))
    }
  }
  process.exitCode = 1
} finally {
  await browser.close()
}
