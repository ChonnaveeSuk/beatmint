// Records the main flow as a backup video for the stage (run with `just record-demo`):
//   home → prompt → song → mint → pay → countdown → a bot plays the song → result →
//   score on chain → the level page with its leaderboard
// With REAL_AI=1 the song comes from the real services; the announcer's voice on the result
// screen is played by the page but, like every other sound, is not in the recording.
// 1920x1080 into fixtures/demo-video/. The browser's recording has no sound, so the level's
// song is mixed in afterwards with ffmpeg, lined up with the moment the song started.
import { execFileSync } from 'node:child_process'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const OUT = new URL('../../fixtures/demo-video/', import.meta.url).pathname
const RAW = `${OUT}raw/`
const PROMPT = process.env.DEMO_PROMPT ?? 'synthwave ขับรถกลางคืน เร็ว มันส์'
const CREATOR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const PLAYER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const SIZE = { width: 1920, height: 1080 }
/** Time for a viewer to read a screen before the next step. */
const READ_MS = 1800

await rm(RAW, { recursive: true, force: true })
await mkdir(RAW, { recursive: true })
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: RAW, size: SIZE } })
const page = await context.newPage()
const videoStartedAt = Date.now()
const button = (text) => page.locator('button', { hasText: text }).first()
const read = (ms = READ_MS) => page.waitForTimeout(ms)
const txDone = (scope, label) => page.locator(`${scope} [data-tx=success]`, { hasText: label }).waitFor({ timeout: 30_000 })
const switchAccount = async (address) => {
  await page.locator('select[aria-label=account]').selectOption(address)
  await page.waitForTimeout(500)
}
const steps = []
const step = (name) => {
  steps.push({ atSeconds: Math.round((Date.now() - videoStartedAt) / 100) / 10, name })
  console.log(`  ${String(steps.at(-1).atSeconds).padStart(5)} s  ${name}`)
}

let songStartedAt = null
let audioUrl = null
try {
  page.on('response', (response) => {
    if (/\/api\/songs\/[0-9a-f]{32}\/audio$/.test(new URL(response.url()).pathname)) audioUrl = response.url()
  })
  await page.goto(WEB, { waitUntil: 'networkidle' })
  step('home')
  await read()

  // ---- prompt → song
  await page.locator('textarea[aria-label=prompt]').waitFor({ timeout: 60_000 })
  await page.locator('textarea[aria-label=prompt]').pressSequentially(PROMPT, { delay: 70 })
  await read(700)
  await page.locator('.hero-prompt button[type=submit]').click()
  step('the song is being made')
  // The real music service takes its time; the mock a few seconds.
  await page.locator('[data-testid=preview-count]').waitFor({ timeout: 360_000 })
  step('the level is ready')
  await page.locator('[data-testid=preview-count]').scrollIntoViewIfNeeded()
  await read(3500)

  // ---- mint
  await button('ใช้ wallet ทดสอบ').click()
  await switchAccount(CREATOR)
  await button('MINT').scrollIntoViewIfNeeded()
  await read(800)
  await button('MINT').click()
  await page.locator('.level-page').waitFor({ timeout: 30_000 })
  step('minted: the level page')
  await read(3000)

  // ---- pay and play
  await switchAccount(PLAYER)
  await button('PAY TO PLAY').click()
  await page.waitForFunction(() => typeof window.__beatmintSongNow === 'function', null, { timeout: 60_000 })
  step('countdown')
  songStartedAt = await page.evaluate(() => Date.now() - window.__beatmintSongNow())
  // The bot presses every note. This browser draws in software and runs its timers late by
  // a varying amount, so the bot keeps measuring how late its presses land and aims that much
  // earlier; what is left over is a spread much like a person's.
  await page.evaluate(() => {
    const codes = ['KeyD', 'KeyF', 'KeyJ', 'KeyK']
    const plan = window.__beatmintNotes().map((note) => ({ tMs: note.tMs, lane: note.lane }))
    let next = 0
    let early = 45
    const timer = setInterval(() => {
      const songNow = window.__beatmintSongNow
      if (!songNow) return clearInterval(timer)
      const now = songNow()
      while (next < plan.length && plan[next].tMs - early <= now) {
        early = Math.max(0, Math.min(120, early + 0.15 * (now - plan[next].tMs)))
        window.dispatchEvent(new KeyboardEvent('keydown', { code: codes[plan[next++].lane], bubbles: true }))
      }
    }, 2)
  })
  await button('ส่งคะแนนขึ้น chain').waitFor({ timeout: 180_000 })
  step('result')
  await read(4000)

  // ---- score on chain → leaderboard
  await button('ส่งคะแนนขึ้น chain').click()
  await txDone('.submit', 'ส่งคะแนน')
  step('score is on the chain')
  await read(2500)
  await button('กลับไปหน้าด่าน').click()
  await page.locator('.board li').first().waitFor({ timeout: 30_000 })
  await page.locator('.board').scrollIntoViewIfNeeded()
  step('leaderboard')
  await read(5000)
} catch (error) {
  const text = await page.evaluate(() => document.body.innerText.replace(/\s*\n\s*/g, ' | ').slice(0, 600)).catch(() => '(page gone)')
  console.error(`\nRECORDING FAILED after "${steps.at(-1)?.name ?? 'start'}": ${error.message.split('\n')[0]}\non screen: ${text}`)
  await context.close()
  await browser.close()
  process.exit(1)
} finally {
  await context.close()
  await browser.close()
}

const [raw] = (await readdir(RAW)).filter((name) => name.endsWith('.webm'))
const silent = `${OUT}beatmint-demo-silent.webm`
await rename(`${RAW}${raw}`, silent)
await rm(RAW, { recursive: true, force: true })
await writeFile(`${OUT}steps.json`, JSON.stringify({ prompt: PROMPT, recordedAt: new Date(videoStartedAt).toISOString(), steps }, null, 2))

// The song starts `offset` seconds into the video. Timers in a busy headless browser are
// coarse, so expect the sound to be within about a tenth of a second of the picture.
const final = `${OUT}beatmint-demo.mp4`
let mixed = false
if (audioUrl && songStartedAt) {
  const offset = Math.max(0, (songStartedAt - videoStartedAt) / 1000)
  const song = `${OUT}song.audio`
  await writeFile(song, Buffer.from(await (await fetch(audioUrl)).arrayBuffer()))
  try {
    execFileSync(
      process.env.FFMPEG || 'ffmpeg',
      ['-v', 'error', '-y', '-i', silent, '-itsoffset', offset.toFixed(3), '-i', song, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', final],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    )
    mixed = true
    console.log(`\n${final}  (song mixed in ${offset.toFixed(1)} s into the video)`)
  } catch (error) {
    console.log(`\nffmpeg could not mix the song in (${error.message.split('\n')[0]}); the silent recording is kept`)
  }
  await rm(song, { force: true })
}
if (!mixed) console.log(`\n${silent}  (no sound: ${audioUrl ? 'ffmpeg failed' : 'the song was not seen being downloaded'})`)
console.log(`DEMO RECORDED: ${steps.length} steps, ${steps.at(-1).atSeconds} s`)
