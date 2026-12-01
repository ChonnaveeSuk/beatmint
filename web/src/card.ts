/** The result card: a picture of a finished run that a player can save and share. */
import type { Summary } from './engine'
import { qrModules } from './qr'

export interface CardData {
  title: string
  summary: Summary
  /** Where the level can be played; drawn as a QR code. Omitted for songs that are not on chain. */
  levelUrl?: string
}

export const CARD_WIDTH = 1080
export const CARD_HEIGHT = 1350

const RANK_COLORS: Record<string, string> = { S: '#ffd23f', A: '#7dff5a', B: '#35e0ff', C: '#b9b0e6', D: '#ff3d81' }

/** A file name from the level title: safe on every OS, never empty. Thai letters are kept. */
export function cardFileName(title: string): string {
  const reserved = '\\/:*?"<>|'
  const name = Array.from(title.normalize('NFC'))
    // Reserved characters and control characters become word breaks.
    .map((char) => (reserved.includes(char) || char.charCodeAt(0) < 32 ? ' ' : char))
    .join('')
    .split(/\s+/)
    // A word made only of dots would climb directories or hide the file.
    .filter((word) => word.replace(/\./g, '') !== '')
    .join('-')
    .slice(0, 60)
  return `beatmint-${name || 'result'}.png`
}

/** Breaks text into at most `maxLines` lines no wider than `maxWidth`; the last one ends in … if cut. */
export function wrapText(text: string, maxWidth: number, maxLines: number, measure: (text: string) => number): string[] {
  const lines: string[] = []
  let line = ''
  // Thai has no spaces between words, so wrap by character and prefer breaking at a space.
  for (const char of Array.from(text.trim())) {
    if (measure(line + char) <= maxWidth) {
      line += char
      continue
    }
    if (char === ' ') {
      // The line is full exactly at a word break.
      lines.push(line.trimEnd())
      line = ''
      if (lines.length === maxLines) break
      continue
    }
    const space = line.lastIndexOf(' ')
    const keep = space > line.length * 0.5 ? line.slice(0, space) : line
    const carry = space > line.length * 0.5 ? line.slice(space + 1) : ''
    lines.push(keep.trimEnd())
    line = (carry + char).trimStart()
    if (lines.length === maxLines) break
  }
  if (lines.length < maxLines && line) lines.push(line)
  else if (lines.length === maxLines && line) {
    let last = lines[maxLines - 1]
    while (last && measure(`${last}…`) > maxWidth) last = last.slice(0, -1)
    lines[maxLines - 1] = `${last}…`
  }
  return lines
}

export function drawCard(canvas: HTMLCanvasElement, data: CardData): void {
  canvas.width = CARD_WIDTH
  canvas.height = CARD_HEIGHT
  const context = canvas.getContext('2d')
  if (!context) throw new Error('this browser cannot draw the card')
  const { summary } = data
  const display = '"Press Start 2P", monospace'
  const body = '"Chakra Petch", system-ui, sans-serif'

  const sky = context.createLinearGradient(0, 0, 0, CARD_HEIGHT)
  sky.addColorStop(0, '#3a1d6e')
  sky.addColorStop(0.45, '#0d0a1f')
  sky.addColorStop(1, '#0a0718')
  context.fillStyle = sky
  context.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT)
  // Four lanes running up the card, like the playfield.
  const lanes = ['#ff3d81', '#35e0ff', '#ffd23f', '#7dff5a']
  lanes.forEach((color, lane) => {
    context.globalAlpha = 0.07
    context.fillStyle = color
    context.fillRect(60 + lane * 240, 0, 240, CARD_HEIGHT)
  })
  context.globalAlpha = 1
  context.strokeStyle = '#2c2463'
  context.lineWidth = 12
  context.strokeRect(30, 30, CARD_WIDTH - 60, CARD_HEIGHT - 60)

  context.textBaseline = 'alphabetic'
  context.font = `64px ${display}`
  context.fillStyle = '#ff3d81'
  context.fillText('BEAT', 96, 172)
  const beat = context.measureText('BEAT').width
  context.fillStyle = '#7dff5a'
  context.fillText('MINT', 96 + beat, 172)

  context.fillStyle = '#f6f1ff'
  context.font = `600 60px ${body}`
  const titleLines = wrapText(data.title, CARD_WIDTH - 192, 2, (text) => context.measureText(text).width)
  titleLines.forEach((line, index) => context.fillText(line, 96, 290 + index * 74))

  const rankColor = RANK_COLORS[summary.rank] ?? '#f6f1ff'
  context.font = `300px ${display}`
  context.fillStyle = '#05030f'
  context.fillText(summary.rank, 110, 774)
  context.fillStyle = rankColor
  context.fillText(summary.rank, 96, 760)

  context.textAlign = 'right'
  context.fillStyle = '#b9b0e6'
  context.font = `500 40px ${body}`
  context.fillText('SCORE', CARD_WIDTH - 96, 560)
  context.fillStyle = '#f6f1ff'
  context.font = `76px ${display}`
  context.fillText(String(summary.score).padStart(7, '0'), CARD_WIDTH - 96, 660)
  context.fillStyle = '#b9b0e6'
  context.font = `500 40px ${body}`
  context.fillText(`ACC ${(summary.accuracyBp / 100).toFixed(2)}%  ·  MAX COMBO ${summary.maxCombo}`, CARD_WIDTH - 96, 740)
  context.textAlign = 'left'

  const tally: [string, number, string][] = [
    ['PERFECT', summary.perfect, '#ffd23f'],
    ['GREAT', summary.great, '#35e0ff'],
    ['GOOD', summary.good, '#7dff5a'],
    ['MISS', summary.miss, '#ff3d81'],
  ]
  tally.forEach(([label, count, color], index) => {
    const x = 96 + index * 228
    context.fillStyle = color
    context.font = `52px ${display}`
    context.fillText(String(count), x, 900)
    context.fillStyle = '#b9b0e6'
    context.font = `500 30px ${body}`
    context.fillText(label, x, 946)
  })

  if (data.levelUrl) {
    const modules = qrModules(data.levelUrl)
    const quiet = 3
    const cell = Math.floor(280 / (modules.length + quiet * 2))
    const size = cell * (modules.length + quiet * 2)
    const x = CARD_WIDTH - 96 - size
    const y = CARD_HEIGHT - 96 - size
    context.fillStyle = '#ffffff'
    context.fillRect(x, y, size, size)
    context.fillStyle = '#000000'
    modules.forEach((row, r) => row.forEach((dark, c) => dark && context.fillRect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell, cell)))
    context.fillStyle = '#f6f1ff'
    context.font = `600 44px ${body}`
    context.fillText('เล่นด่านนี้ ท้าคะแนนฉัน', 96, CARD_HEIGHT - 250)
    context.fillStyle = '#b9b0e6'
    context.font = `500 30px ${body}`
    wrapText(data.levelUrl.replace(/^https?:\/\//, ''), x - 96 - 40, 2, (text) => context.measureText(text).width).forEach((line, index) =>
      context.fillText(line, 96, CARD_HEIGHT - 196 + index * 40),
    )
  } else {
    context.fillStyle = '#b9b0e6'
    context.font = `500 34px ${body}`
    context.fillText('พิมพ์ · แต่งเพลง · เล่น · mint', 96, CARD_HEIGHT - 120)
  }
}

/** Draws the card and hands it to the browser as a PNG download. */
export async function downloadCard(data: CardData): Promise<void> {
  await Promise.all([document.fonts.load('64px "Press Start 2P"'), document.fonts.load('600 60px "Chakra Petch"', data.title)]).catch(() => undefined)
  const canvas = document.createElement('canvas')
  drawCard(canvas, data)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('could not make the image')
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = cardFileName(data.title)
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
