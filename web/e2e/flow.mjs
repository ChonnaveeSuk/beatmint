// End-to-end walk through the whole product on a local chain:
//   mint → pay → play → submit score → close round → claim → withdraw
// Run with `just e2e`, which starts anvil, the server and the web app first.
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const RPC = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8545'
const CREATOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const PLAYER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const EXPECT_TX_TYPE = process.env.TX_TYPE === 'legacy' ? '0x0' : '0x2'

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

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
const page = await browser.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const button = (text) => page.locator('button', { hasText: text }).first()
const txDone = (scope, label) => page.locator(`${scope} [data-tx=success]`, { hasText: label }).waitFor({ timeout: 30_000 })
const switchAccount = async (address) => {
  await page.locator('select[aria-label=account]').selectOption(address)
  await page.waitForTimeout(500)
}

try {
  const config = await (await fetch(`${WEB}/api/config`)).json()
  check('server reports the local chain', config.chain?.chainId === 31337, JSON.stringify(config.chain))
  const { usdt, vault } = config.chain
  const before = { creator: await usdtBalance(usdt, CREATOR), player: await usdtBalance(usdt, PLAYER), vault: await usdtBalance(usdt, vault) }
  const firstBlock = Number(await rpc('eth_blockNumber'))

  await page.goto(WEB)
  // A debug-mode run cannot be submitted; make sure a previous session did not leave it on.
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  await button('ใช้ wallet ทดสอบ').click()
  await switchAccount(CREATOR)
  check('server makes songs in mock mode', config.ai === 'mock', String(config.ai))
  await page.locator('textarea[aria-label=prompt]').fill('synthwave night drive fast')
  await button('แต่งเพลง').click()
  await page.locator('.busy', { hasText: 'AI กำลังคิด' }).waitFor({ timeout: 10_000 })
  await page.locator('.busy', { hasText: 'กำลังแต่งเพลง "synthwave night drive fast"' }).waitFor({ timeout: 10_000 })
  check('each generation stage was shown while it ran', true)
  await button('MINT').click()
  await page.locator('.level-page').waitFor({ timeout: 30_000 })
  const levelId = Number(await page.locator('.level-page').getAttribute('data-level'))
  check('creator minted a level', levelId >= 1 && page.url().endsWith(`#/level/${levelId}`))

  await switchAccount(PLAYER)
  const fee = 1_000_000n
  await button('PAY TO PLAY').click()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 30_000 })
  check('player paid and the game started', true)

  // A stand-in player: presses each note with a human-like spread, and skips a few.
  const hash = await page.evaluate(async (id) => {
    const cfg = await (await fetch('/api/config')).json()
    const data = `0x5f7a1c53${id.toString(16).padStart(64, '0')}` // beatmapHashOf(uint256)
    const reply = await fetch(cfg.chain.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: cfg.chain.levels, data }, 'latest'] }),
    })
    return (await reply.json()).result
  }, levelId)
  check('level has a beatmap hash on chain', /^0x[0-9a-f]{64}$/.test(hash) && !/^0x0+$/.test(hash), hash)
  await page.evaluate(async (beatmapHash) => {
    const map = await (await fetch(`/api/levels/${beatmapHash}/beatmap.json`)).json()
    const codes = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
    let seed = 777
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    const plan = map.notes
      .map((note) => ({ at: note.tMs + Math.round((random() + random() + random() - 1.5) * 40) - 20, lane: note.lane }))
      .filter((_, index) => index % 11 !== 7)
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
  }, hash)

  await button('ส่งคะแนนขึ้น chain').waitFor({ timeout: 90_000 })
  const shown = Number(await page.locator('.result .score').first().textContent())
  check('the run scored points', shown > 0, `score ${shown}`)
  const line = await page.locator('[data-testid=commentary]').textContent({ timeout: 10_000 })
  check('the result has a line of commentary naming the level', line.includes('synthwave night drive fast'), line)
  await button('ส่งคะแนนขึ้น chain').click()
  await txDone('.submit', 'ส่งคะแนน')
  const signed = Number((await page.locator('[data-testid=signed-score]').textContent()).replace(/\D/g, ''))
  check('server signed the same score the browser showed', signed === shown, `${signed} vs ${shown}`)

  await button('กลับไปหน้าด่าน').click()
  await page.locator('.board li').first().waitFor()
  const top = await page.locator('.board li').first().innerText()
  check('leaderboard shows the player first with that score', top.includes(String(shown)) && top.includes(PLAYER.slice(0, 6)), top.replace(/\n/g, ' '))
  check('player cannot close the round', (await button('ปิดรอบ').count()) === 0)

  await switchAccount(CREATOR)
  // The round has a minimum age; move the local chain's clock past it.
  await rpc('evm_increaseTime', [3600])
  await rpc('evm_mine')
  await page.reload()
  await button('ใช้ wallet ทดสอบ').click()
  await switchAccount(CREATOR)
  await button('ปิดรอบ').click()
  await txDone('.level-page', 'ปิดรอบ')
  check('creator closed the round', true)
  check('creator is not offered the prize', (await button('รับรางวัล').count()) === 0)

  await switchAccount(PLAYER)
  await button('รับรางวัล').click()
  await txDone('.level-page', 'รับรางวัล')
  await page.locator('[data-testid=last-round]', { hasText: 'รับรางวัลแล้ว' }).waitFor()
  check('winner claimed the prize', true)

  await switchAccount(CREATOR)
  await button('ผู้สร้าง').click()
  await page.locator('[data-testid=withdrawable]', { hasText: '0.7' }).waitFor()
  await button('WITHDRAW').click()
  await txDone('main', 'ถอนรายได้')
  check('creator withdrew earnings', true)

  const after = { creator: await usdtBalance(usdt, CREATOR), player: await usdtBalance(usdt, PLAYER), vault: await usdtBalance(usdt, vault) }
  const creatorShare = (fee * 7000n) / 10000n
  check('creator gained 70% of the fee', after.creator - before.creator === creatorShare, `${after.creator - before.creator}`)
  check('player paid the fee and won the 30% pool back', before.player - after.player === creatorShare, `${before.player - after.player}`)
  check('nothing is left in the vault', after.vault === before.vault, `${after.vault}`)

  const types = new Set()
  const lastBlock = Number(await rpc('eth_blockNumber'))
  for (let number = firstBlock + 1; number <= lastBlock; number++) {
    const block = await rpc('eth_getBlockByNumber', [`0x${number.toString(16)}`, true])
    for (const tx of block.transactions) {
      types.add(tx.type)
      const offered = BigInt(tx.maxFeePerGas ?? tx.gasPrice)
      const baseFee = BigInt(block.baseFeePerGas ?? 0)
      if (offered < (baseFee * 115n) / 100n) throw new Error(`FAILED: transaction ${tx.hash} offered ${offered}, under 115% of base fee ${baseFee}`)
    }
  }
  check(`every transaction was type ${EXPECT_TX_TYPE} with head-room over the base fee`, types.size === 1 && types.has(EXPECT_TX_TYPE), [...types].join(','))
  check('no uncaught errors in the page', pageErrors.length === 0, pageErrors.join(' | '))
  console.log(`\nE2E PASSED: ${steps.length} checks`)
} catch (error) {
  console.error(`\n${error.message}`)
  await page.screenshot({ path: 'e2e/failure.png' }).catch(() => {})
  console.error('page text:', (await page.locator('body').innerText().catch(() => '')).slice(0, 600).replace(/\n+/g, ' | '))
  process.exitCode = 1
} finally {
  await browser.close()
}
