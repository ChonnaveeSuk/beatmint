import { Application, Graphics, Text } from 'pixi.js'
import type { Beatmap } from '../engine'
import { GRADE_LABELS, LANE_COLORS, LANE_KEYS } from './lanes'
import { countdownDigit } from './sfx'

const GRADE_COLORS = [0xffd23f, 0x35e0ff, 0x7dff5a, 0xff3d81]
const MISS = 3
const DISPLAY_FONT = '"Press Start 2P", monospace'

// Note states: 0 = waiting to be judged.
const HIT = 1
const MISSED = 2

interface Burst {
  lane: number
  atMs: number
  grade: number
}

/**
 * Draws the playfield. Everything that moves is positioned from the song time passed to
 * `render`, so the picture is always a pure function of the audio clock.
 */
export class Stage {
  readonly rendererName: string

  private readonly background = new Graphics()
  private readonly notes = new Graphics()
  private readonly effects = new Graphics()
  private readonly keyLabels: Text[]
  private readonly judgeText: Text
  private readonly comboText: Text
  private readonly comboLabel: Text
  private readonly scoreText: Text

  private readonly noteState: Uint8Array
  private firstLive = 0
  private readonly pressedAt = [-1e9, -1e9, -1e9, -1e9]
  private bursts: Burst[] = []
  private judged = { grade: 0, atMs: -1e9 }
  private comboChangedAt = -1e9
  private shakeAt = -1e9
  private shakeSize = 0
  private milestone = { value: 0, atMs: -1e9 }
  private readonly milestoneText: Text
  /** False when the player asked for reduced motion: no shake, no zooming text. */
  private readonly motion: boolean
  private lastCombo = 0

  private width = 0
  private height = 0
  private laneWidth = 0
  private left = 0
  private hitY = 0

  private readonly app: Application
  private readonly beatmap: Beatmap
  private readonly travelMs: number

  private constructor(app: Application, beatmap: Beatmap, travelMs: number, keyLabels: boolean, motion: boolean) {
    this.motion = motion
    this.app = app
    this.beatmap = beatmap
    this.travelMs = travelMs
    this.rendererName = app.renderer.name
    this.noteState = new Uint8Array(beatmap.notes.length)

    const text = (size: number, fill: number) => {
      const t = new Text({
        text: '',
        style: { fontFamily: DISPLAY_FONT, fontSize: size, fill, stroke: { color: 0x05030f, width: Math.max(4, size / 4) } },
      })
      t.anchor.set(0.5)
      return t
    }
    this.keyLabels = LANE_KEYS.map((key, lane) => {
      const label = text(16, LANE_COLORS[lane])
      label.text = key
      label.visible = keyLabels
      return label
    })
    this.judgeText = text(26, 0xffffff)
    this.comboText = text(44, 0xffffff)
    this.comboLabel = text(12, 0xb9b0e6)
    this.scoreText = text(18, 0xffffff)
    this.milestoneText = text(22, 0xffd23f)

    app.stage.addChild(this.background, this.notes, this.effects, ...this.keyLabels)
    app.stage.addChild(this.comboText, this.comboLabel, this.judgeText, this.scoreText, this.milestoneText)
  }

  /** Prefers WebGPU and falls back to WebGL when the browser has no usable adapter. */
  /** `keyLabels`: print D F J K under the lanes; pointless on a touch screen. */
  static async create(host: HTMLElement, beatmap: Beatmap, travelMs: number, keyLabels = true, motion = true): Promise<Stage> {
    await document.fonts.load(`16px ${DISPLAY_FONT}`).catch(() => undefined)
    const app = new Application()
    await app.init({
      preference: 'webgpu',
      resizeTo: host,
      background: 0x0d0a1f,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    host.appendChild(app.canvas)
    return new Stage(app, beatmap, travelMs, keyLabels, motion)
  }

  onFrame(callback: () => void): void {
    this.app.ticker.add(callback)
  }

  /** Lane under a horizontal position in CSS pixels relative to the canvas, for touch input. */
  laneAt(x: number): number | undefined {
    const lane = Math.floor((x - this.left) / this.laneWidth)
    return lane >= 0 && lane < 4 ? lane : undefined
  }

  /** Like `laneAt`, but a touch just outside the playfield counts for the nearest lane. */
  laneNear(x: number): number {
    return Math.max(0, Math.min(3, Math.floor((x - this.left) / this.laneWidth)))
  }

  press(lane: number, nowMs: number): void {
    this.pressedAt[lane] = nowMs
  }

  hit(note: number, grade: number, nowMs: number): void {
    this.noteState[note] = HIT
    this.bursts.push({ lane: this.beatmap.notes[note].lane, atMs: nowMs, grade })
    this.judged = { grade, atMs: nowMs }
  }

  miss(note: number, nowMs: number): void {
    this.noteState[note] = MISSED
    this.judged = { grade: MISS, atMs: nowMs }
    this.shake(nowMs, 3)
  }

  /** A short, light jolt of the whole playfield, `size` pixels at its start. */
  shake(nowMs: number, size: number): void {
    this.shakeAt = nowMs
    this.shakeSize = size
  }

  /** Celebrates a combo milestone (50, 100, ...) with a banner and a flash down the lanes. */
  celebrate(combo: number, nowMs: number): void {
    this.milestone = { value: combo, atMs: nowMs }
    this.shake(nowMs, 5)
  }

  private layout(width: number, height: number): void {
    this.width = width
    this.height = height
    this.laneWidth = Math.min(120, Math.floor((width * 0.92) / 4))
    this.left = (width - this.laneWidth * 4) / 2
    this.hitY = height - Math.max(96, height * 0.17)
    const { left, laneWidth, hitY } = this
    const right = left + laneWidth * 4

    const g = this.background.clear()
    for (let lane = 0; lane < 4; lane++) {
      const x = left + lane * laneWidth
      g.rect(x, 0, laneWidth, height).fill({ color: LANE_COLORS[lane], alpha: lane % 2 ? 0.045 : 0.07 })
      g.roundRect(x + 6, hitY - 14, laneWidth - 12, 28, 8).stroke({ width: 3, color: LANE_COLORS[lane], alpha: 0.9 })
      this.keyLabels[lane].position.set(x + laneWidth / 2, hitY + 44)
    }
    for (let edge = 0; edge <= 4; edge++) {
      const bold = edge === 0 || edge === 4
      g.rect(left + edge * laneWidth - (bold ? 2 : 1), 0, bold ? 4 : 2, height).fill({ color: 0xffffff, alpha: bold ? 0.55 : 0.12 })
    }
    g.rect(left, hitY - 1, right - left, 2).fill({ color: 0xffffff, alpha: 0.45 })

    this.scoreText.position.set(width / 2, 30)
    this.comboText.position.set(width / 2, height * 0.24)
    this.comboLabel.position.set(width / 2, height * 0.24 + 40)
    this.judgeText.position.set(width / 2, hitY - Math.min(190, height * 0.3))
    this.milestoneText.position.set(width / 2, height * 0.24 - 62)
  }

  private yAt(noteMs: number, nowMs: number): number {
    return this.hitY - ((noteMs - nowMs) / this.travelMs) * this.hitY
  }

  render(nowMs: number, score: number, combo: number): void {
    const { width, height } = this.app.screen
    if (width !== this.width || height !== this.height) this.layout(width, height)
    const { left, laneWidth, hitY, travelMs } = this
    const notes = this.beatmap.notes

    const g = this.notes.clear()
    if (this.beatmap.bpmX100 > 0) {
      const period = 6_000_000 / this.beatmap.bpmX100
      const firstBeat = Math.ceil((nowMs - 200 - this.beatmap.offsetMs) / period)
      for (let t = this.beatmap.offsetMs + firstBeat * period; t < nowMs + travelMs; t += period) {
        g.rect(left, this.yAt(t, nowMs) - 1, laneWidth * 4, 2).fill({ color: 0xffffff, alpha: 0.07 })
      }
    }
    while (this.firstLive < notes.length && notes[this.firstLive].tMs < nowMs - 500) this.firstLive++
    for (let i = this.firstLive; i < notes.length; i++) {
      const note = notes[i]
      if (note.tMs > nowMs + travelMs) break
      const state = this.noteState[i]
      if (state === HIT) continue
      const alpha = state === MISSED ? 0.22 : 1
      const x = left + note.lane * laneWidth
      const y = this.yAt(note.tMs, nowMs)
      g.roundRect(x + 8, y - 11, laneWidth - 16, 22, 7).fill({ color: LANE_COLORS[note.lane], alpha })
      g.roundRect(x + 13, y - 8, laneWidth - 26, 5, 2).fill({ color: 0xffffff, alpha: 0.5 * alpha })
    }

    const fx = this.effects.clear()
    for (let lane = 0; lane < 4; lane++) {
      const age = nowMs - this.pressedAt[lane]
      if (age < 0 || age >= 160) continue
      const fade = 1 - age / 160
      const x = left + lane * laneWidth
      fx.rect(x, hitY - 240, laneWidth, 240).fill({ color: LANE_COLORS[lane], alpha: 0.2 * fade })
      fx.roundRect(x + 6, hitY - 14, laneWidth - 12, 28, 8).fill({ color: LANE_COLORS[lane], alpha: 0.85 * fade })
    }
    this.bursts = this.bursts.filter((b) => nowMs - b.atMs < 300)
    for (const burst of this.bursts) {
      const progress = Math.max(0, (nowMs - burst.atMs) / 300)
      const grow = 4 + progress * 30
      const x = left + burst.lane * laneWidth
      fx.roundRect(x + 6 - grow, hitY - 14 - grow, laneWidth - 12 + grow * 2, 28 + grow * 2, 8 + grow).stroke({
        width: 5 * (1 - progress) + 1,
        color: GRADE_COLORS[burst.grade],
        alpha: 1 - progress,
      })
    }

    // The jolt dies away in 140 ms; drawn by moving the whole scene, never the hit line's timing.
    const shakeAge = nowMs - this.shakeAt
    if (this.motion && shakeAge >= 0 && shakeAge < 140) {
      const size = this.shakeSize * (1 - shakeAge / 140)
      this.app.stage.position.set(Math.sin(shakeAge * 0.9) * size, Math.cos(shakeAge * 1.3) * size * 0.6)
    } else {
      this.app.stage.position.set(0, 0)
    }

    const milestoneAge = nowMs - this.milestone.atMs
    if (milestoneAge >= 0 && milestoneAge < 1100) {
      const fade = 1 - milestoneAge / 1100
      this.milestoneText.text = `${this.milestone.value} COMBO!`
      this.milestoneText.alpha = Math.min(1, fade * 2)
      this.milestoneText.scale.set(this.motion ? 1 + 0.5 * Math.max(0, 1 - milestoneAge / 180) : 1)
      if (this.motion) {
        for (let lane = 0; lane < 4; lane++) {
          fx.rect(left + lane * laneWidth, 0, laneWidth, this.height).fill({ color: LANE_COLORS[lane], alpha: 0.22 * fade * fade })
        }
      }
    } else {
      this.milestoneText.alpha = 0
    }

    const digit = countdownDigit(nowMs)
    if (nowMs < 0 || (nowMs < 500 && this.judged.atMs < 0)) {
      // 3, 2, 1 through the lead-in, then GO until the first note is judged.
      this.judgeText.text = digit === null ? 'READY' : digit === 0 ? 'GO!' : String(digit)
      this.judgeText.style.fill = digit === 0 ? 0x7dff5a : 0xffffff
      this.judgeText.alpha = 1
      const sinceTick = digit === null || digit === 0 ? nowMs : (nowMs + 2400) % 800
      this.judgeText.scale.set(this.motion && digit !== null ? 1 + 0.6 * Math.max(0, 1 - Math.max(0, sinceTick) / 200) : 1)
    } else {
      const age = nowMs - this.judged.atMs
      this.judgeText.text = GRADE_LABELS[this.judged.grade]
      this.judgeText.style.fill = GRADE_COLORS[this.judged.grade]
      this.judgeText.alpha = age < 0 || age > 650 ? 0 : age < 450 ? 1 : 1 - (age - 450) / 200
      this.judgeText.scale.set(this.motion ? 1 + 0.35 * Math.max(0, 1 - age / 110) : 1)
    }

    if (combo !== this.lastCombo) {
      this.lastCombo = combo
      this.comboChangedAt = nowMs
    }
    const showCombo = combo >= 2
    this.comboText.text = showCombo ? String(combo) : ''
    this.comboLabel.text = showCombo ? 'COMBO' : ''
    this.comboText.scale.set(this.motion ? 1 + 0.25 * Math.max(0, 1 - (nowMs - this.comboChangedAt) / 100) : 1)
    this.scoreText.text = String(score).padStart(7, '0')
  }

  destroy(): void {
    this.app.destroy(true, { children: true })
  }
}
