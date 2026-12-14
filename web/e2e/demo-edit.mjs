// Cuts the raw Boss Rush recording (record-rush-demo.mjs, in target/demo-video/raw/) into
//   target/demo-video/beatmint-demo.mp4    2-3 min, 1920x1080, 30 fps, H.264 + AAC
//   target/demo-video/beatmint-teaser.mp4  30 s of highlights
//   target/demo-video/frames/              a still every 10 s of each, to look at
// The projector screen is the picture; in the scenes where the phone plays, the phone is a
// small frame in the bottom right corner. Each page was kept as the frames the browser drew,
// each with the moment it was drawn, so picture and sound need no lining up.
// The sound is the game's own: every sound a page started (the level's song, the boss's
// voice, the announcer, the hit and miss effects), as the page decoded it from the real file,
// put back at the moment the page started it, mixed by this script and encoded by ffmpeg.
// Thai captions (Chakra Petch) and the end card are drawn by the browser into PNGs, so Thai
// is shaped as on the site. Calls no service.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const ROOT = new URL('../../', import.meta.url).pathname
const OUT = `${ROOT}target/demo-video/`
const RAW = `${OUT}raw/`
const WORK = `${OUT}work/`
const FRAMES = `${OUT}frames/`
const FONTS = `${ROOT}web/node_modules/@fontsource/`
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const RATE = 48_000
const W = 1920
const H = 1080
/** The phone's frame in the corner (its 540x1168 frames shrunk to this), with a border; larger
 * while it plays (so the hit effects, FEVER! and Minty can be seen) and while its result
 * screen shows the score going up. */
const INSET = { width: 270, height: 584, border: 5, margin: 24 }
const BIG_INSET = { width: 400, height: 865, border: 6, margin: 24 }

const timeline = JSON.parse(await readFile(`${RAW}timeline.json`, 'utf8'))
await rm(WORK, { recursive: true, force: true })
await rm(FRAMES, { recursive: true, force: true })
await mkdir(WORK, { recursive: true })
await mkdir(FRAMES, { recursive: true })

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { maxBuffer: 1 << 30, ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 6).join(' ')}…: ${String(result.stderr).slice(-1500)}`)
  return result
}
const ffmpeg = (args) => run(FFMPEG, ['-hide_banner', '-v', 'error', '-y', ...args])
const duration = (file) => Number(run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).stdout.toString().trim())

// ---- the pictures: each page's frames, with the moment (wall clock, ms) each was drawn
const framesOf = async (name) => JSON.parse(await readFile(`${RAW}${name}-frames.json`, 'utf8'))
const pictures = { host: await framesOf('host'), phone: await framesOf('phone') }
const SEC = 1000
/** The mixed sound track starts with the projector's first frame; seconds on it. */
const T0 = pictures.host[0].at
const at = (wall) => (wall - T0) / SEC
const mark = (name, nth = 0) => {
  const found = timeline.marks.filter((m) => m.name === name)[nth]
  if (!found) throw new Error(`no mark "${name}" (${nth}) in the timeline`)
  return found.at
}
console.log(`  ${pictures.host.length} frames of the projector, ${pictures.phone.length} of the phone, over ${at(timeline.marks.at(-1).at).toFixed(0)} s`)

/** The frames of a page on screen from `from` to `to` (wall ms), as an ffconcat list. */
async function frameList(name, from, to, file) {
  const list = pictures[name]
  let i = Math.max(0, list.findLastIndex((frame) => frame.at <= from))
  const lines = ['ffconcat version 1.0']
  let last = null
  for (; i < list.length && list[i].at < to; i++) {
    const start = last === null ? from : list[i].at
    const end = Math.min(list[i + 1]?.at ?? to, to)
    if (end <= start) continue
    last = `${RAW}${list[i].file}`
    lines.push(`file '${last}'`, `duration ${((end - start) / SEC).toFixed(4)}`)
  }
  if (last === null) throw new Error(`no ${name} frames between ${at(from).toFixed(1)} s and ${at(to).toFixed(1)} s`)
  // The last frame is listed again, or the time it stays on screen is lost.
  lines.push(`file '${last}'`)
  await writeFile(file, lines.join('\n'))
  return file
}

// ---- the sound, on the projector's timeline
console.log('mixing the sound the pages played')
function decode(file) {
  const out = run(FFMPEG, ['-hide_banner', '-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(RATE), '-']).stdout
  return new Float32Array(out.buffer, out.byteOffset, out.length / 4)
}
const frames = Math.ceil((at(timeline.marks.at(-1).at) + 3) * RATE)
const tracks = { song: new Float32Array(frames * 2), voice: new Float32Array(frames * 2), effect: new Float32Array(frames * 2) }
const kinds = { song: 0, voice: 0, effect: 0 }
let songAudio = null
for (const name of ['host', 'phone']) {
  const { events, sounds } = timeline.pages[name].audio
  const decoded = new Map(sounds.map((sound) => [sound.id, { ...sound, pcm: decode(`${RAW}${sound.file}`) }]))
  for (const event of events) {
    const sound = decoded.get(event.id)
    if (!sound) continue
    // The level's song is the one long sound; the boss's and the announcer's lines last a few
    // seconds; the effects are short.
    const kind = sound.seconds > 20 ? 'song' : sound.seconds >= 2.6 ? 'voice' : 'effect'
    if (kind === 'song') songAudio = sound.pcm
    kinds[kind]++
    const start = Math.round(at(event.at) * RATE)
    const from = Math.round(event.offset * RATE)
    let length = sound.pcm.length / 2 - from
    if (event.duration !== null) length = Math.min(length, Math.round(event.duration * RATE))
    if (event.stopAt !== null) length = Math.min(length, Math.max(0, Math.round(at(event.stopAt) * RATE) - start))
    const track = tracks[kind]
    for (let i = 0; i < length; i++) {
      const at = start + i
      if (at < 0 || at >= frames) continue
      track[at * 2] += sound.pcm[(from + i) * 2]
      track[at * 2 + 1] += sound.pcm[(from + i) * 2 + 1]
    }
  }
}
console.log(`  ${kinds.song} song, ${kinds.voice} voice lines, ${kinds.effect} effects`)
// The song dips while someone speaks, so the words are heard.
const BLOCK = RATE / 100
const duck = new Float32Array(Math.ceil(frames / BLOCK))
for (let b = 0; b < duck.length; b++) {
  let energy = 0
  for (let i = b * BLOCK; i < Math.min(frames, (b + 1) * BLOCK); i++) energy += Math.abs(tracks.voice[i * 2]) + Math.abs(tracks.voice[i * 2 + 1])
  duck[b] = energy / BLOCK > 0.004 ? 1 : 0
}
// After the phone's run the projector plays no music of its own; from the first K.O. on, the
// level's song runs quietly underneath as a bed (the only sound not where the game played it).
const BED_FROM = Math.round(at(mark('ko-1')) * RATE)
const BED_GAIN = 0.24
let level = 0
const master = new Float32Array(frames * 2)
for (let b = 0; b < duck.length; b++) {
  // Down in 80 ms, back up over 400 ms.
  const want = duck.slice(Math.max(0, b - 15), b + 15).some((v) => v) ? 1 : 0
  level += (want - level) * (want > level ? 0.12 : 0.025)
  const songGain = 0.8 * (1 - 0.55 * level)
  for (let i = b * BLOCK; i < Math.min(frames, (b + 1) * BLOCK); i++) {
    let bed = [0, 0]
    if (songAudio && i >= BED_FROM) {
      const k = i - BED_FROM
      const j = k % (songAudio.length / 2)
      const fade = Math.min(1, k / (2 * RATE))
      bed = [songAudio[j * 2] * BED_GAIN * fade, songAudio[j * 2 + 1] * BED_GAIN * fade]
    }
    for (const c of [0, 1]) master[i * 2 + c] = (tracks.song[i * 2 + c] + bed[c]) * songGain + tracks.voice[i * 2 + c] * 1.05 + tracks.effect[i * 2 + c] * 0.5
  }
}
// Loud enough, and the rare pile-up of effects is rounded off instead of clipped.
const sorted = Float32Array.from(master.filter((_, i) => i % 7 === 0), Math.abs).sort()
const loud = sorted[Math.floor(sorted.length * 0.9995)] || 1
const norm = 0.8 / loud
for (let i = 0; i < master.length; i++) master[i] = Math.tanh(master[i] * norm) / norm
function wav(samples, file) {
  const pcm = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(RATE, 24)
  header.writeUInt32LE(RATE * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return writeFile(file, Buffer.concat([header, pcm]))
}
await wav(master.map((v) => v * norm), `${WORK}master.wav`)
// Under the end card: a few seconds of the level's song, fading out.
const END_SECONDS = 5
const ending = new Float32Array(END_SECONDS * RATE * 2)
if (songAudio) {
  const from = Math.max(0, Math.floor(songAudio.length / 2 - (END_SECONDS + 12) * RATE))
  for (let i = 0; i < END_SECONDS * RATE; i++) {
    const fade = Math.min(1, i / (0.4 * RATE)) * Math.min(1, (END_SECONDS * RATE - i) / (2.5 * RATE))
    for (const c of [0, 1]) ending[i * 2 + c] = (songAudio[(from + i) * 2 + c] ?? 0) * 0.55 * norm * fade
  }
}
await wav(ending, `${WORK}ending.wav`)

// ---- captions, the "a minute later" card and the end card, drawn by the browser
const levelSeconds = Math.round((mark('ready') - mark('forge')) / SEC)
const hp = timeline.hitPoints ?? []
const CAPTIONS = {
  home: 'BeatMint · เกมจังหวะที่ทั้งห้องเล่นด้วยกัน',
  typing: 'พิมพ์หนึ่งประโยคบนจอ host',
  forge: `AI แต่งเพลงใหม่ + สร้างบอส 3 ร่าง · ด่านพร้อมใน ${levelSeconds} วินาที`,
  boss: 'บอสร่างแรกโผล่ · สแกน QR เข้าเล่นได้เลย ไม่ต้องมี wallet',
  join: 'มือถือเข้าเล่นทันที ไม่ต้องมี wallet ไม่ต้องจ่ายค่า gas',
  play: 'กดตรงจังหวะ = ดาเมจใส่บอส · พลาดแล้วบอสสวนกลับ',
  room: 'ทั้งห้องช่วยกันตีบอสตัวเดียว · HP บนจอใหญ่ลดสด',
  sent: 'จบเพลง คะแนนขึ้น chain ให้อัตโนมัติ (relayer จ่าย gas ให้)',
  ko: 'บอสร่างแรกแพ้ · TOP DAMAGE ของทั้งห้อง',
  form2: `host กด "ปิดรอบ + บอสใหม่" · BOSS 2/3 ร่างคลั่ง HP ×1.5${hp[1] ? ` (${hp[1].toLocaleString('en-US')})` : ''}`,
  nft: 'ด่านเป็น NFT บน KUB Chain · รายได้ 70% เข้าผู้สร้าง',
  form3: `ร่างสุดท้าย BOSS 3/3 · HP ×2${hp[2] ? ` (${hp[2].toLocaleString('en-US')})` : ''}`,
  last: 'ทั้งห้องช่วยกันโค่นร่างสุดท้าย',
  done: 'ALL BOSSES DEFEATED · 5 อันดับดาเมจรวมทั้ง 3 ร่าง',
}

// The Thai and the Latin halves of Chakra Petch, with the ranges @fontsource gives them.
const THAI = 'U+02D7,U+0303,U+0331,U+0E01-0E5B,U+200C-200D,U+25CC'
const LATIN = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD'
const fontFace = (family, file, weight, range) => `@font-face { font-family: '${family}'; src: url('file://${FONTS}${file}') format('woff2'); font-weight: ${weight}; unicode-range: ${range}; }`
const style = `
${fontFace('Chakra Petch', 'chakra-petch/files/chakra-petch-thai-600-normal.woff2', 600, THAI)}
${fontFace('Chakra Petch', 'chakra-petch/files/chakra-petch-latin-600-normal.woff2', 600, LATIN)}
${fontFace('Chakra Petch', 'chakra-petch/files/chakra-petch-thai-700-normal.woff2', 700, THAI)}
${fontFace('Chakra Petch', 'chakra-petch/files/chakra-petch-latin-700-normal.woff2', 700, LATIN)}
${fontFace('Press Start 2P', 'press-start-2p/files/press-start-2p-latin-400-normal.woff2', 400, LATIN)}
html, body { margin: 0; width: ${W}px; height: ${H}px; background: transparent; overflow: hidden; font-family: 'Chakra Petch', sans-serif; }
.caption { position: absolute; bottom: 44px; padding: 16px 32px 18px; font-size: 44px; line-height: 1.35; font-weight: 600; color: #f6f1ff;
  background: rgba(13, 10, 31, 0.9); border-left: 10px solid #ff3d81; box-shadow: 8px 8px 0 #05030f; }
.caption { width: max-content; white-space: nowrap; }
.caption.center { left: 50%; transform: translateX(-50%); }
.caption.left { left: 48px; }
.card { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; background: rgba(5, 3, 15, 0.86); color: #ffd23f; }
.card b { font-size: 120px; font-weight: 700; text-shadow: 6px 6px 0 #ff3d81; }
.card span { margin-top: 18px; font-size: 38px; color: #b9b0e6; font-weight: 600; }
.end { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; background: #0d0a1f; }
.end h1 { margin: 0; font-family: 'Press Start 2P', monospace; font-weight: 400; font-size: 132px; letter-spacing: 0.04em; color: #f6f1ff; text-shadow: 9px 9px 0 #ff3d81, 18px 18px 0 #05030f; }
.end h1 span { color: #7dff5a; }
.end .url { margin-top: 64px; font-size: 76px; font-weight: 700; color: #35e0ff; letter-spacing: 0.04em; }
.end .tag { margin-top: 26px; font-size: 36px; font-weight: 600; color: #b9b0e6; letter-spacing: 0.12em; }
`
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: W, height: H } })
async function draw(name, body, check = null, right = W) {
  await writeFile(`${WORK}${name}.html`, `<!doctype html><html lang="th"><head><meta charset="utf-8"><style>${style}</style></head><body data-right="${right}">${body}</body></html>`)
  await page.goto(`file://${WORK}${name}.html`)
  await page.evaluate(async () => {
    await document.fonts.ready
    await Promise.all([...document.fonts].map((font) => font.load()))
  })
  if (check) {
    const fits = await page.evaluate(check)
    if (fits !== true) throw new Error(`the caption "${name}" does not fit: ${fits}`)
  }
  await page.screenshot({ path: `${WORK}${name}.png`, omitBackground: true })
  return `${WORK}${name}.png`
}
// A caption stays on one line, inside the frame, and clear of the phone when the phone is shown.
const PHONE_LEFT = W - BIG_INSET.width - BIG_INSET.border * 2 - BIG_INSET.margin
const fitsOnScreen = () => {
  const box = document.querySelector('.caption').getBoundingClientRect()
  const right = Number(document.body.dataset.right)
  const fonts = [...document.fonts].filter((font) => font.status === 'loaded').map((font) => font.family.replace(/["']/g, ''))
  if (!fonts.includes('Chakra Petch')) return 'Chakra Petch did not load'
  if (box.left < 24 || box.right > right) return `it runs from ${Math.round(box.left)} to ${Math.round(box.right)} px (limit ${right})`
  if (box.height > 110) return `it is ${Math.round(box.height)} px tall (more than one line)`
  return true
}
const captionPng = {}
for (const [key, text] of Object.entries(CAPTIONS)) {
  for (const side of ['center', 'left']) {
    const right = side === 'left' ? PHONE_LEFT - 24 : W - 24
    captionPng[`${key}-${side}`] = await draw(`caption-${key}-${side}`, `<div class="caption ${side}">${text}</div>`, fitsOnScreen, right)
  }
}
const minuteCard = await draw('card-minute', '<div class="card"><b>60 วินาทีต่อมา</b><span>เร่งเวลาบน chain ทดสอบให้ครบรอบ (ปิดรอบได้หลังเล่นไป 1 นาที)</span></div>')
const endCard = await draw('end-card', '<div class="end"><h1>BEAT<span>MINT</span></h1><div class="url">beatmint.party</div><div class="tag">พิมพ์ · แต่งเพลง · เล่น · mint</div></div>')
await browser.close()

// ---- the scenes, as stretches of the projector's timeline
const scene = (name, from, to, options = {}) => ({ name, from, to, ...options })
const play = [mark('phone-song'), mark('phone-result')]
const mid = (play[0] + play[1]) / 2
const SCENES = [
  // A slow zoom on the projector's scenes, so a screen waiting for the next hit does not look
  // stuck; scenes that follow on zoom back the way they came, so the cut does not jump.
  scene('home', mark('home'), mark('home') + 4.5 * SEC, { caption: 'home', zoom: [1, 1.06] }),
  scene('typing', mark('typing') - 1 * SEC, mark('forge') + 1 * SEC, { caption: 'typing', zoom: [1, 1.03] }),
  scene('forge', mark('forge') + 1 * SEC, mark('ready') + 0.5 * SEC, { caption: 'forge', zoom: [1.03, 1] }),
  scene('boss', mark('ready') + 0.5 * SEC, mark('ready') + 5.5 * SEC, { caption: 'boss', zoom: [1, 1.05] }),
  scene('join', mark('phone-join') - 0.5 * SEC, play[0], { caption: 'join', phone: true }),
  scene('play', play[0], mid, { caption: 'play', phone: true, big: true, joined: true }),
  scene('room', mid, play[1], { caption: 'room', phone: true, big: true, joined: true }),
  scene('sent', play[1], Math.max(mark('phone-scrolled'), mark('phone-sent')) + 3 * SEC, { caption: 'sent', phone: true, big: true, joined: true }),
  scene('ko', mark('ko-1') - 0.5 * SEC, mark('ko-1') + 4.5 * SEC, { caption: 'ko', zoom: [1, 1.05] }),
  scene('form2', mark('a-minute-later', 0), mark('form-2') + 5 * SEC, { caption: 'form2', card: 1.8, zoom: [1, 1.04] }),
  scene('fight2', mark('form-2') + 5 * SEC, mark('ko-2') + 2.5 * SEC, { caption: 'nft', joined: true, zoom: [1.04, 1] }),
  scene('form3', mark('a-minute-later', 1), mark('form-3') + 5 * SEC, { caption: 'form3', card: 1.8, zoom: [1, 1.04] }),
  scene('fight3', mark('form-3') + 5 * SEC, mark('all-defeated'), { caption: 'last', joined: true, zoom: [1.04, 1] }),
  scene('done', mark('all-defeated'), Math.min(mark('all-defeated') + 9.5 * SEC, mark('all-defeated-gone')), { caption: 'done', joined: true, zoom: [1, 1.05] }),
]
for (const s of SCENES) {
  if (!(s.to > s.from)) throw new Error(`scene ${s.name} is empty (${at(s.from)}-${at(s.to)} s)`)
  s.length = (s.to - s.from) / SEC
}
// Scenes that follow on from each other keep the sound going; at a cut it fades quickly.
const followsOn = (before, after) => !!before && !!after && after.joined && Math.abs(before.to - after.from) < 10
for (const [i, s] of SCENES.entries()) {
  s.fadeIn = !followsOn(SCENES[i - 1], s)
  s.fadeOut = !followsOn(s, SCENES[i + 1])
}

console.log('cutting the scenes')
async function encodeScene(s, file) {
  const length = s.length
  const inputs = ['-f', 'concat', '-safe', '0', '-i', await frameList('host', s.from, s.to, `${file}.host.txt`)]
  const frames = Math.round(length * 30)
  // Zoomed on a frame twice the size, so the slow zoom moves by half pixels and does not shake.
  const zoom = s.zoom ? `,scale=${W * 2}:${H * 2}:flags=bicubic,zoompan=z='${s.zoom[0]}+${(s.zoom[1] - s.zoom[0]).toFixed(3)}*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=30` : ''
  const filters = [`[0:v]fps=30,scale=${W}:${H},setpts=PTS-STARTPTS${zoom}[v0]`]
  let last = 'v0'
  let n = 1
  if (s.phone) {
    inputs.push('-f', 'concat', '-safe', '0', '-i', await frameList('phone', s.from, s.to, `${file}.phone.txt`))
    const { width, height, border, margin } = s.big ? BIG_INSET : INSET
    filters.push(`[${n}:v]fps=30,setpts=PTS-STARTPTS,scale=${width}:${height},pad=${width + border * 2}:${height + border * 2}:${border}:${border}:color=0x35e0ff[ph]`)
    filters.push(`[${last}][ph]overlay=x=W-w-${margin}:y=H-h-${margin}:eof_action=pass[v${n}]`)
    last = `v${n++}`
  }
  if (s.card) {
    inputs.push('-loop', '1', '-t', String(s.card), '-i', minuteCard)
    filters.push(`[${last}][${n}:v]overlay=0:0:eof_action=pass[v${n}]`)
    last = `v${n++}`
  }
  if (s.caption) {
    inputs.push('-loop', '1', '-t', length.toFixed(3), '-i', captionPng[`${s.caption}-${s.phone ? 'left' : 'center'}`])
    // Over the card the caption waits until the card has gone.
    filters.push(`[${last}][${n}:v]overlay=0:0:eof_action=pass${s.card ? `:enable='gte(t,${s.card})'` : ''}[v${n}]`)
    last = `v${n++}`
  }
  inputs.push('-ss', at(s.from).toFixed(3), '-t', length.toFixed(3), '-i', `${WORK}master.wav`)
  const fades = [s.fadeIn ? 'afade=t=in:d=0.08' : null, s.fadeOut ? `afade=t=out:st=${(length - 0.12).toFixed(3)}:d=0.12` : null].filter(Boolean)
  filters.push(`[${n}:a]${fades.length ? fades.join(',') : 'anull'}[a]`)
  ffmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', `[${last}]`, '-map', '[a]', '-t', length.toFixed(3), '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', String(RATE), file])
}
const clips = []
for (const [i, s] of SCENES.entries()) {
  const file = `${WORK}scene-${String(i).padStart(2, '0')}-${s.name}.mkv`
  await encodeScene(s, file)
  clips.push({ ...s, file })
  console.log(`  ${s.name.padEnd(7)} ${s.length.toFixed(1).padStart(5)} s`)
}
const endClip = `${WORK}scene-99-end.mkv`
ffmpeg(['-loop', '1', '-t', String(END_SECONDS), '-framerate', '30', '-i', endCard, '-i', `${WORK}ending.wav`, '-filter_complex', `[0:v]fps=30,format=yuv420p,fade=t=in:d=0.5[v]`, '-map', '[v]', '-map', '1:a', '-t', String(END_SECONDS), '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', String(RATE), endClip])
clips.push({ name: 'end', file: endClip, length: END_SECONDS })

/** Joins pieces into one H.264 + AAC mp4 (the picture is copied, the sound encoded once). */
async function join(pieces, file) {
  const list = `${WORK}${file.split('/').at(-1)}.txt`
  await writeFile(list, pieces.map((piece) => `file '${piece}'`).join('\n'))
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', String(RATE), '-movflags', '+faststart', file])
}
const DEMO = `${OUT}beatmint-demo.mp4`
await join(clips.map((clip) => clip.file), DEMO)

// ---- the teaser: the best few seconds of the main scenes
console.log('the teaser')
const pick = (name, start, seconds) => {
  const clip = clips.find((c) => c.name === name)
  if (!clip) return null
  const from = start < 0 ? Math.max(0, clip.length + start) : Math.min(start, Math.max(0, clip.length - seconds))
  return { clip, from, seconds: Math.min(seconds, clip.length - from) }
}
// In the phone's run, from just before FEVER! comes on (the bot says when), else 6 s in.
const song = timeline.marks.find((m) => m.name === 'phone-song')
const feverIn = song?.fever?.length ? (song.songAt + song.fever[0] - play[0]) / SEC - 0.6 : 6
const highlights = [pick('typing', -3, 3), pick('forge', -2.5, 2.5), pick('boss', 0.5, 3), pick('play', feverIn, 4), pick('room', 3, 4), pick('ko', 0, 3), pick('form2', 2, 3.5), pick('done', 0.5, 4), pick('end', 0, 3)].filter(Boolean)
const pieces = []
for (const [i, h] of highlights.entries()) {
  const file = `${WORK}teaser-${i}.mkv`
  ffmpeg(['-ss', h.from.toFixed(3), '-t', h.seconds.toFixed(3), '-i', h.clip.file, '-af', `afade=t=in:d=0.1,afade=t=out:st=${(h.seconds - 0.2).toFixed(3)}:d=0.2`, '-t', h.seconds.toFixed(3), '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', String(RATE), file])
  pieces.push(file)
}
const TEASER = `${OUT}beatmint-teaser.mp4`
await join(pieces, TEASER)

// ---- stills every 10 s, and what ffmpeg sees in them
console.log('stills and checks')
const report = {}
for (const [name, file] of [['demo', DEMO], ['teaser', TEASER]]) {
  ffmpeg(['-i', file, '-vf', 'fps=1/10', `${FRAMES}${name}-%02d.png`])
  const probe = run(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,sample_rate,channels', '-of', 'json', file]).stdout.toString()
  const looked = run(FFMPEG, ['-hide_banner', '-i', file, '-vf', 'blackdetect=d=0.5:pix_th=0.06,freezedetect=n=0.002:d=4', '-af', 'volumedetect', '-f', 'null', '-']).stderr.toString()
  report[name] = {
    file,
    seconds: Number(duration(file).toFixed(2)),
    streams: JSON.parse(probe).streams,
    black: [...looked.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]),
    frozen: [...looked.matchAll(/freeze_start: ([\d.]+)[\s\S]*?freeze_duration: ([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]),
    meanVolume: /mean_volume: (-?[\d.]+) dB/.exec(looked)?.[1],
    maxVolume: /max_volume: (-?[\d.]+) dB/.exec(looked)?.[1],
  }
}
report.scenes = clips.map((c) => ({ name: c.name, seconds: Number(c.length.toFixed(2)), caption: c.caption ? CAPTIONS[c.caption] : null }))
report.sounds = kinds
await writeFile(`${OUT}edit-report.json`, JSON.stringify(report, null, 2))
for (const name of ['demo', 'teaser']) {
  const r = report[name]
  console.log(`  ${r.file}: ${r.seconds} s · black ${JSON.stringify(r.black)} · frozen ${JSON.stringify(r.frozen)} · volume mean ${r.meanVolume} dB, max ${r.maxVolume} dB`)
}
if (!existsSync(DEMO) || !existsSync(TEASER)) process.exit(1)
console.log(`\nDEMO EDITED: ${DEMO} (${report.demo.seconds} s) and ${TEASER} (${report.teaser.seconds} s); stills in ${FRAMES}`)
