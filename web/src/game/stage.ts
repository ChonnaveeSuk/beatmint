import { Application, Container, Graphics, Sprite, Text, Texture } from 'pixi.js'
import type { BossSprite } from '../boss'
import type { Beatmap } from '../engine'
import { Effects } from './effects'
import { FEVER_COMBO, GRADE_SIZE, RING_POOL, addRgb, beatAccent, beatOnGrid, beatPulse, comboGlow, feverPop, gradeHop, gradePop, laneDark, laneFlash, missEdge, receptorSquash, ringAt } from './flair'
import { GRADE_LABELS, LANE_COLORS, LANE_KEYS } from './lanes'
import { MINTY_JUMP_PX, MINTY_POSES, MINTY_SIZE, type MintyFrame, type MintyPose, mintyAt, newMintyCues, paintMinty } from './mascot'
import { countdownDigit } from './sfx'

const GRADE_COLORS = [0xffd23f, 0x35e0ff, 0x7dff5a, 0xff3d81]
/** The damage a hit of each grade does to the boss (engine boss::hit_damage), in its grade's colour. */
const DAMAGE_COLORS = new Map([
  [100, GRADE_COLORS[0]],
  [70, GRADE_COLORS[1]],
  [40, GRADE_COLORS[2]],
])
const MISS = 3
const DISPLAY_FONT = '"Press Start 2P", monospace'
/** The pixel font has no Thai; Thai labels use the body face. */
const BODY_FONT = '"Chakra Petch", system-ui, sans-serif'
const BACKGROUND = 0x0d0a1f
/** Bars of the spectrum drawn on each side of the playfield. */
const SPECTRUM_BARS = 36
/** The lane guide (D F J K, or "tap") stays this long into the song before it has faded. */
const GUIDE_FADE_MS = 500

/** Where the playfield sits; lets the screen place its own panels around it. */
export interface StageGeometry {
  /** True on a wide screen: the stage leaves score and combo to the side panels. */
  wide: boolean
  fieldLeft: number
  fieldWidth: number
}

export interface StageOptions {
  /** Print D F J K under the lanes; pointless on a touch screen. */
  keyLabels: boolean
  /**
   * Full effects ("ลูกเล่น: เต็ม"); false for the light set ("น้อย", the default with reduced
   * motion): no shake, no zooming text, no spectrum, no combo lights, beat, red edges or Minty,
   * and a lighter hit. Can change mid-song with `setMotion`.
   */
  motion: boolean
  /** Touch screen: the lane guide says "tap" instead of naming keys. */
  touch: boolean
  onLayout?: (geometry: StageGeometry) => void
  /** Pixels at the top of the field taken by something drawn over it (the boss box). */
  topInset?: number
}

// Note states: 0 = waiting to be judged.
const HIT = 1
const MISSED = 2

/** Outlines around a receptor at once, at most (a hit draws one for 300 ms); the oldest is reused. */
const BURST_POOL = 8
/** Each lane's own colour over the background, at rest: even lanes a little stronger. */
const LANE_REST = [0.07, 0.045]
/**
 * Each lane's colour is drawn this strong and its Graphics' alpha brings it down to what the
 * moment needs: the rest, or brighter when the lane flashes. The flash then costs no pixel
 * that is not drawn anyway (a sprite over the lane did, and slowed phones down).
 */
const LANE_FILL_DRAWN = 0.45
/** On the beat each lane's colour grows by this share of its rest, the first beat of a bar the most. */
const BEAT_BRIGHTEN = 0.6
/** The screen's edges are left out below this strength, between beats. */
const EDGE_MIN_ALPHA = 0.03
/** The three lines between the lanes, drawn this strong; their Graphics' alpha sets the moment's. */
const INNER_LINES_DRAWN = 0.6
/** Their strength at rest, and their colour when the combo lights them. */
const INNER_LINES_REST = 0.12
const GLOW_COLOR = 0x9ffcff

/**
 * A soft bar of light, clear at both sides and bright in the middle; stretched and tinted.
 * Across (left to right), or `down` (top to bottom).
 */
function glowTexture(down = false): Texture {
  const canvas = document.createElement('canvas')
  canvas.width = down ? 4 : 64
  canvas.height = down ? 64 : 4
  const context = canvas.getContext('2d')
  if (context) {
    const gradient = down ? context.createLinearGradient(0, 0, 0, 64) : context.createLinearGradient(0, 0, 64, 0)
    gradient.addColorStop(0, 'rgba(255,255,255,0)')
    gradient.addColorStop(0.5, 'rgba(255,255,255,1)')
    gradient.addColorStop(1, 'rgba(255,255,255,0)')
    context.fillStyle = gradient
    context.fillRect(0, 0, canvas.width, canvas.height)
  }
  return Texture.from(canvas)
}

/** Each of Minty's poses as a texture of 16 x 16 pixels, scaled up without smoothing. */
function mintyTextures(): Record<MintyPose, Texture> {
  const textures = {} as Record<MintyPose, Texture>
  for (const pose of MINTY_POSES) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = MINTY_SIZE
    const context = canvas.getContext('2d')
    if (context) paintMinty(context, pose)
    const texture = Texture.from(canvas)
    texture.source.scaleMode = 'nearest'
    textures[pose] = texture
  }
  return textures
}

/** The colours a fever cycles through, one per beat: the lanes' own. */
const FEVER_COLORS = LANE_COLORS

/**
 * Draws the playfield. Everything that moves is positioned from the song time passed to
 * `render`, so the picture is always a pure function of the audio clock.
 */
export class Stage {
  readonly rendererName: string

  private readonly spectrum = new Graphics()
  private readonly background = new Graphics()
  private readonly guide = new Graphics()
  private readonly guideLabels: Text[]
  private bins: Uint8Array | null = null
  private wide = false
  /** Size of everything in the playfield relative to the 120 px lane it was drawn for. */
  private unit = 1
  private readonly onLayout?: (geometry: StageGeometry) => void
  private readonly topInset: number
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
  // Outlines bursting from a receptor: fixed slots, so a hit creates nothing.
  private readonly burstLane = new Uint8Array(BURST_POOL)
  private readonly burstGrade = new Uint8Array(BURST_POOL)
  private readonly burstAt = new Float64Array(BURST_POOL).fill(-1e9)
  private nextBurst = 0
  private judgedGrade = 0
  private judgedAt = -1e9
  // A hit: the receptor squashes and springs back, a ring flies out of it, the lane flashes
  // and the grade word pops. All made with the stage; the rings are fixed slots, drawn as
  // strokes with the bursts.
  private readonly receptors: Container[] = []
  private readonly receptorFill: Graphics[] = []
  private readonly receptorLine: Graphics[] = []
  private readonly hitAt = new Float64Array(4).fill(-1e9)
  private readonly laneFills: Graphics[] = []
  private readonly laneFillShown = new Float32Array(4).fill(-1)
  private readonly ringAt = new Float64Array(RING_POOL).fill(-1e9)
  private readonly ringLane = new Uint8Array(RING_POOL)
  private readonly ringGrade = new Uint8Array(RING_POOL)
  private readonly ringPoint = new Float32Array(2)
  private nextRing = 0
  private readonly gradeText: Text
  /** The words that fade in and out; each is left out of the frame while clear. */
  private readonly fadingWords: Text[]
  // The combo: the lanes' edges glow from 20 in a row; from 50, FEVER! and a background that
  // changes colour on every beat, until the next miss. The background is the renderer's own
  // clear colour, so the fever fills no extra pixel.
  private readonly beat = new Float64Array(2)
  private beatNote = 0
  private clearShown = BACKGROUND
  /** The field's two outer edges and the three lines between its lanes: a soft light on each. */
  private readonly edgeGlows: Sprite[] = []
  /** The lines between the lanes, brighter and coloured while the combo glows. */
  private readonly innerLines = new Graphics()
  private innerLinesShown = -1
  private readonly feverText: Text
  private inFever = false
  private feverAt = -1e9
  private feverEndAt = -1e9
  // The beat: the field (the lanes' own colours) and the screen's two edges pulse lightly
  // on every beat of the song.
  private readonly screenEdges: Sprite[] = []
  private beatShown = 0
  // A miss: the screen's edges flash red (left, right, top, bottom) and the lane darkens.
  private readonly missEdges: Sprite[] = []
  private readonly laneDarks: Sprite[] = []
  private readonly missLaneAt = new Float64Array(4).fill(-1e9)
  private missAt = -1e9
  // Minty, beside the lanes (or under the receptors on a narrow screen), never over a note.
  private readonly mintyLooks = mintyTextures()
  private readonly minty = new Sprite(Texture.EMPTY)
  private readonly mintyCues = newMintyCues()
  private readonly mintyFrame: MintyFrame = { pose: 'idle', dx: 0, dy: 0, rotation: 0, squash: 1 }
  /** Where Minty's feet are and how big its pixels are; pixel 0 when there is no room for it. */
  private mintyX = 0
  private mintyFeet = 0
  private mintyPixel = 0
  private comboChangedAt = -1e9
  private shakeAt = -1e9
  private shakeSize = 0
  private milestone = { value: 0, atMs: -1e9 }
  /** Every tenth note in a row the combo number jumps. */
  private comboPopAt = -1e9
  private readonly juice: Effects
  private readonly milestoneText: Text
  private motion: boolean
  private lastCombo = 0

  private width = 0
  private height = 0
  private laneWidth = 0
  private left = 0
  private hitY = 0

  private readonly app: Application
  private readonly beatmap: Beatmap
  private readonly travelMs: number

  private constructor(app: Application, beatmap: Beatmap, travelMs: number, options: StageOptions) {
    const { keyLabels, motion, touch } = options
    this.motion = motion
    this.onLayout = options.onLayout
    this.topInset = options.topInset ?? 0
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
    this.gradeText = text(32, 0xffffff)
    this.gradeText.alpha = 0
    this.feverText = text(30, 0xffffff)
    this.feverText.text = 'FEVER!'
    this.feverText.alpha = 0
    this.comboText = text(44, 0xffffff)
    this.comboLabel = text(12, 0xb9b0e6)
    this.scoreText = text(18, 0xffffff)
    this.milestoneText = text(22, 0xffd23f)
    this.fadingWords = [this.judgeText, this.gradeText, this.feverText, this.milestoneText]
    // Made now, all of them: nothing is created while the song plays.
    this.juice = new Effects(motion, [...DAMAGE_COLORS.keys()], (value) => {
      const label = text(16, DAMAGE_COLORS.get(value) ?? 0xffffff)
      label.text = `-${value}`
      return label
    })

    this.guideLabels = LANE_KEYS.map((key, lane) => {
      const label = text(40, LANE_COLORS[lane])
      label.text = touch ? 'แตะ' : key
      if (touch) {
        label.style.fontFamily = BODY_FONT
        label.style.fontWeight = '700'
        // Thai letters close up under the heavy outline the pixel font wears.
        label.style.stroke = { color: 0x05030f, width: 3 }
      }
      return label
    })

    for (let lane = 0; lane < 4; lane++) {
      this.laneFills.push(new Graphics())
      const receptor = new Container()
      const fill = new Graphics()
      fill.alpha = 0
      const line = new Graphics()
      receptor.addChild(fill, line)
      this.receptors.push(receptor)
      this.receptorFill.push(fill)
      this.receptorLine.push(line)
    }
    const glow = glowTexture()
    for (let side = 0; side < 2; side++) {
      // Centred on the screen's edge: only its inner half shows, bright at the edge.
      const sprite = new Sprite(glow)
      sprite.anchor.set(0.5, 0)
      sprite.tint = 0x35e0ff
      sprite.blendMode = 'add'
      sprite.visible = false
      this.screenEdges.push(sprite)
    }
    for (let edge = 0; edge <= 4; edge++) {
      const sprite = new Sprite(glow)
      sprite.anchor.set(0.5, 0)
      sprite.blendMode = 'add'
      sprite.visible = false
      this.edgeGlows.push(sprite)
    }
    const glowDown = glowTexture(true)
    for (let side = 0; side < 4; side++) {
      const sprite = new Sprite(side < 2 ? glow : glowDown)
      sprite.anchor.set(side < 2 ? 0.5 : 0, side < 2 ? 0 : 0.5)
      sprite.tint = 0xff2a4a
      sprite.visible = false
      this.missEdges.push(sprite)
    }
    for (let lane = 0; lane < 4; lane++) {
      const shade = new Sprite(Texture.WHITE)
      shade.tint = 0x000000
      shade.visible = false
      this.laneDarks.push(shade)
    }
    this.minty.texture = this.mintyLooks.idle
    // Pivot at the bottom of the picture (two empty rows under its feet), so it sways on them.
    this.minty.anchor.set(0.5, 1)
    this.minty.visible = false

    app.stage.addChild(this.spectrum, ...this.laneFills, this.background, this.innerLines, ...this.screenEdges, ...this.edgeGlows, ...this.receptors, this.notes, ...this.laneDarks, this.effects, this.juice.layer, ...this.keyLabels, this.guide, ...this.guideLabels)
    app.stage.addChild(this.minty, ...this.missEdges)
    app.stage.addChild(this.comboText, this.comboLabel, this.feverText, this.judgeText, this.gradeText, this.scoreText, this.milestoneText)
  }

  /** Prefers WebGPU and falls back to WebGL when the browser has no usable adapter. */
  static async create(host: HTMLElement, beatmap: Beatmap, travelMs: number, options: StageOptions): Promise<Stage> {
    await document.fonts.load(`16px ${DISPLAY_FONT}`).catch(() => undefined)
    if (options.touch) await document.fonts.load(`700 16px ${BODY_FONT}`, 'แตะ').catch(() => undefined)
    const app = new Application()
    await app.init({
      preference: 'webgpu',
      resizeTo: host,
      background: BACKGROUND,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    host.appendChild(app.canvas)
    return new Stage(app, beatmap, travelMs, options)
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
    const lane = this.beatmap.notes[note].lane
    const burst = this.nextBurst
    this.nextBurst = (burst + 1) % BURST_POOL
    this.burstLane[burst] = lane
    this.burstGrade[burst] = grade
    this.burstAt[burst] = nowMs
    this.judgedGrade = grade
    this.judgedAt = nowMs
    this.hitAt[lane] = nowMs
    const ring = this.nextRing
    this.nextRing = (ring + 1) % RING_POOL
    this.ringAt[ring] = nowMs
    this.ringLane[ring] = lane
    this.ringGrade[ring] = grade
    this.juice.spark(this.laneCentre(lane), this.hitY, grade, LANE_COLORS[lane], nowMs, this.unit)
    // A PERFECT makes Minty jump; one already in the air lands first unless it is coming down.
    if (grade === 0 && nowMs - this.mintyCues.jumpAt > 200) this.mintyCues.jumpAt = nowMs
  }

  /** The damage a hit did to the boss rises from the receptor it was played on. */
  damage(lane: number, amount: number, nowMs: number): void {
    this.juice.damage(amount, this.laneCentre(lane), this.hitY - 34 * this.unit, nowMs)
  }

  /** The combo number jumps: another ten in a row. */
  comboPop(nowMs: number): void {
    this.comboPopAt = nowMs
  }

  /**
   * The boss bursts into its pixels where the page draws it (`at`, the sprite's place on the
   * page). Nothing happens with reduced motion: the fallen boss is shown still instead.
   */
  explode(sprite: BossSprite, at: DOMRect, nowMs: number): void {
    if (!this.motion) return
    const canvas = this.app.canvas.getBoundingClientRect()
    this.juice.explode(sprite, { x: at.left - canvas.left, y: at.top - canvas.top, width: at.width, height: at.height }, nowMs)
  }

  /** Sparks and pixels alive now; for the end-to-end test. */
  liveEffects(nowMs: number): { sparks: number; pixels: number } {
    return this.juice.live(nowMs)
  }

  private laneCentre(lane: number): number {
    return this.left + lane * this.laneWidth + this.laneWidth / 2
  }

  miss(note: number, nowMs: number): void {
    this.noteState[note] = MISSED
    this.judgedGrade = MISS
    this.judgedAt = nowMs
    this.missAt = nowMs
    this.missLaneAt[this.beatmap.notes[note].lane] = nowMs
    this.mintyCues.missAt = nowMs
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

  /** The newest frequency data of the song (0-255 per bin), or null for none. Drawn on wide screens only. */
  setSpectrum(bins: Uint8Array | null): void {
    this.bins = bins
  }

  private layout(width: number, height: number): void {
    this.width = width
    this.height = height
    // A projector or desktop: the playfield grows with the screen and the sides are left
    // for the panels. Anything narrower (a phone held upright) keeps the compact layout.
    this.wide = width >= 1100 && width >= height * 1.3
    this.laneWidth = this.wide
      ? Math.min(Math.floor((width * 0.44) / 4), Math.max(120, Math.min(190, Math.round(height * 0.16))))
      : Math.min(120, Math.floor((width * 0.92) / 4))
    this.unit = this.wide ? this.laneWidth / 120 : 1
    this.left = (width - this.laneWidth * 4) / 2
    this.hitY = height - Math.max(96, height * 0.17)
    const { left, laneWidth, hitY, unit } = this
    const right = left + laneWidth * 4
    const bar = 14 * unit

    const g = this.background.clear()
    for (let lane = 0; lane < 4; lane++) {
      const x = left + lane * laneWidth
      this.laneFills[lane].clear().rect(x, 0, laneWidth, height).fill({ color: LANE_COLORS[lane], alpha: LANE_FILL_DRAWN })
      this.laneFillShown[lane] = -1
      // The receptor is drawn around its own centre, so it squashes in place.
      const half = laneWidth / 2 - 6
      this.receptors[lane].position.set(x + laneWidth / 2, hitY)
      this.receptorLine[lane].clear().roundRect(-half, -bar, half * 2, bar * 2, 8 * unit).stroke({ width: 3 * unit, color: LANE_COLORS[lane], alpha: 0.9 })
      this.receptorFill[lane].clear().roundRect(-half, -bar, half * 2, bar * 2, 8 * unit).fill({ color: LANE_COLORS[lane], alpha: 0.85 })
      this.keyLabels[lane].position.set(x + laneWidth / 2, hitY + 44 * unit)
      this.keyLabels[lane].style.fontSize = 16 * unit
      const guide = this.guideLabels[lane]
      guide.style.fontSize = guide.text.length > 1 ? laneWidth * 0.24 : laneWidth * 0.3
      guide.position.set(x + laneWidth / 2, hitY - laneWidth * 0.95)
    }
    this.judgeText.style.fontSize = 26 * unit
    this.gradeText.style.fontSize = 32 * unit
    this.feverText.style.fontSize = 30 * unit
    const edgeWidth = (this.wide ? 70 : 26) * unit
    const redWidth = (this.wide ? 110 : 40) * unit
    this.missEdges[0].position.set(0, 0)
    this.missEdges[1].position.set(width, 0)
    this.missEdges[0].setSize(redWidth * 2, height)
    this.missEdges[1].setSize(redWidth * 2, height)
    this.missEdges[2].position.set(0, 0)
    this.missEdges[3].position.set(0, height)
    this.missEdges[2].setSize(width, redWidth * 2)
    this.missEdges[3].setSize(width, redWidth * 2)
    for (let lane = 0; lane < 4; lane++) {
      this.laneDarks[lane].position.set(left + lane * laneWidth, 0)
      this.laneDarks[lane].setSize(laneWidth, height)
    }
    for (let side = 0; side < 2; side++) {
      this.screenEdges[side].position.set(side ? width : 0, 0)
      this.screenEdges[side].setSize(edgeWidth * 2, height)
    }
    for (let edge = 0; edge <= 4; edge++) {
      this.edgeGlows[edge].position.set(left + edge * laneWidth, 0)
      this.edgeGlows[edge].setSize((edge === 0 || edge === 4 ? 30 : 10) * unit, height)
    }
    this.milestoneText.style.fontSize = 22 * unit
    for (const own of [this.scoreText, this.comboText, this.comboLabel]) own.visible = !this.wide
    this.onLayout?.({ wide: this.wide, fieldLeft: left, fieldWidth: laneWidth * 4 })
    for (const edge of [0, 4]) g.rect(left + edge * laneWidth - 2, 0, 4, height).fill({ color: 0xffffff, alpha: 0.55 })
    const lines = this.innerLines.clear()
    for (let edge = 1; edge <= 3; edge++) lines.rect(left + edge * laneWidth - 1, 0, 2, height).fill({ color: 0xffffff, alpha: INNER_LINES_DRAWN })
    this.innerLinesShown = -1
    g.rect(left, hitY - 1, right - left, 2).fill({ color: 0xffffff, alpha: 0.45 })

    this.scoreText.position.set(width / 2, 30 + this.topInset)
    this.comboText.position.set(width / 2, height * 0.24)
    this.comboLabel.position.set(width / 2, height * 0.24 + 40)
    this.judgeText.position.set(width / 2, hitY - Math.min(190, height * 0.3))
    this.gradeText.position.x = width / 2
    this.milestoneText.position.set(width / 2, height * 0.24 - 62)
    // Above the grade word, clear of the combo and of the boss's rage warning (34 % down).
    this.feverText.position.set(width / 2, hitY - Math.min(190 * unit, height * 0.3) - 74 * unit)
    this.placeMinty(width, height)
  }

  private yAt(noteMs: number, nowMs: number): number {
    return this.hitY - ((noteMs - nowMs) / this.travelMs) * this.hitY
  }

  render(nowMs: number, score: number, combo: number): void {
    const { width, height } = this.app.screen
    if (width !== this.width || height !== this.height) this.layout(width, height)
    const { left, laneWidth, hitY, travelMs, unit } = this
    const notes = this.beatmap.notes
    const bar = 14 * unit
    this.drawSpectrum()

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
      g.roundRect(x + 8, y - 11 * unit, laneWidth - 16, 22 * unit, 7 * unit).fill({ color: LANE_COLORS[note.lane], alpha })
      g.roundRect(x + 13, y - 8 * unit, laneWidth - 26, 5 * unit, 2 * unit).fill({ color: 0xffffff, alpha: 0.5 * alpha })
    }

    const fx = this.effects.clear()
    const motion = this.motion
    this.drawBeat(nowMs)
    // The lanes' colours swell on the beat, but in a fever, where the background takes it.
    const beat = this.inFever ? 0 : this.beatShown * BEAT_BRIGHTEN
    for (let lane = 0; lane < 4; lane++) {
      const age = nowMs - this.pressedAt[lane]
      const pressed = age >= 0 && age < 160
      const fade = pressed ? 1 - age / 160 : 0
      if (pressed) fx.rect(left + lane * laneWidth, hitY - 240, laneWidth, 240).fill({ color: LANE_COLORS[lane], alpha: 0.2 * fade })
      this.receptorFill[lane].alpha = fade
      this.receptorFill[lane].visible = fade > 0
      const sinceHit = nowMs - this.hitAt[lane]
      const squash = receptorSquash(sinceHit, motion)
      // As tall as it is squashed, a little wider: it keeps its volume.
      this.receptors[lane].scale.set(1 + (1 - squash) * 0.5, squash)
      // The lane's own colour, brighter for a moment after a hit.
      const fill = (LANE_REST[lane % 2] * (1 + beat) + laneFlash(sinceHit, motion)) / LANE_FILL_DRAWN
      if (fill !== this.laneFillShown[lane]) this.laneFills[lane].alpha = this.laneFillShown[lane] = fill
    }
    for (let burst = 0; burst < BURST_POOL; burst++) {
      const age = nowMs - this.burstAt[burst]
      if (age < 0 || age >= 300) continue
      const progress = age / 300
      const grow = (4 + progress * 30) * unit
      const x = left + this.burstLane[burst] * laneWidth
      fx.roundRect(x + 6 - grow, hitY - bar - grow, laneWidth - 12 + grow * 2, bar * 2 + grow * 2, 8 * unit + grow).stroke({
        width: (5 * (1 - progress) + 1) * unit,
        color: GRADE_COLORS[this.burstGrade[burst]],
        alpha: 1 - progress,
      })
    }
    // Rings from the receptors' centres: a bright line in a faint wider one, so only the
    // ring's own pixels are drawn.
    const ring = this.ringPoint
    for (let i = 0; i < RING_POOL; i++) {
      if (!ringAt(nowMs - this.ringAt[i], motion, ring)) continue
      const x = this.laneCentre(this.ringLane[i])
      const radius = ring[0] * laneWidth
      const color = GRADE_COLORS[this.ringGrade[i]]
      if (motion) fx.circle(x, hitY, radius).stroke({ width: 10 * unit, color, alpha: ring[1] * 0.3 })
      fx.circle(x, hitY, radius).stroke({ width: 3.5 * unit, color, alpha: ring[1] })
    }
    this.drawCombo(nowMs, combo)
    this.drawMiss(nowMs)
    this.drawMinty(nowMs)


    this.juice.render(nowMs, unit)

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
    const sinceTick = digit === null || digit === 0 ? nowMs : (nowMs + 2400) % 800
    this.drawGuide(nowMs, digit === null || digit === 0 ? 1e9 : sinceTick)
    // The countdown sits above the lane guide; grades appear where they always have.
    const gradeY = hitY - Math.min(190 * unit, this.height * 0.3)
    if (nowMs < 0 || (nowMs < 500 && this.judgedAt < 0)) {
      this.judgeText.position.y = Math.min(gradeY, hitY - laneWidth * 1.3 - 78 * unit)
      // 3, 2, 1 through the lead-in, then GO until the first note is judged.
      this.judgeText.text = digit === null ? 'READY' : digit === 0 ? 'GO!' : String(digit)
      this.judgeText.style.fill = digit === 0 ? 0x7dff5a : 0xffffff
      this.judgeText.alpha = 1
      // The numbers are read from the back of a room: twice the size of a grade.
      const size = digit === null ? 1.3 : 2.2
      this.judgeText.scale.set(size * (this.motion && digit !== null ? 1 + 0.4 * Math.max(0, 1 - Math.max(0, sinceTick) / 200) : 1))
      this.gradeText.alpha = 0
    } else {
      // The grade word: PERFECT the biggest, each in its grade's colour; it pops and bounces.
      const age = nowMs - this.judgedAt
      const grade = this.judgedGrade
      this.judgeText.alpha = 0
      this.gradeText.text = GRADE_LABELS[grade]
      this.gradeText.style.fill = GRADE_COLORS[grade]
      this.gradeText.alpha = age < 0 || age > 650 ? 0 : age < 450 ? 1 : 1 - (age - 450) / 200
      this.gradeText.scale.set(GRADE_SIZE[grade] * gradePop(age, motion))
      this.gradeText.position.y = gradeY - gradeHop(age, motion) * unit
    }

    if (combo !== this.lastCombo) {
      this.lastCombo = combo
      this.comboChangedAt = nowMs
    }
    const showCombo = combo >= 2
    this.comboText.text = showCombo ? String(combo) : ''
    this.comboLabel.text = showCombo ? 'COMBO' : ''
    // Every note in the combo nudges the number; every tenth makes it jump.
    const nudge = 0.25 * Math.max(0, 1 - (nowMs - this.comboChangedAt) / 100)
    const jump = 0.6 * Math.max(0, 1 - (nowMs - this.comboPopAt) / 260)
    this.comboText.scale.set(this.motion ? 1 + Math.max(nudge, jump) : 1)
    this.scoreText.text = String(score).padStart(7, '0')
    // A clear word still costs its pixels to draw: leave it out until it shows.
    for (const word of this.fadingWords) word.visible = word.alpha > 0
  }

  /**
   * The song's beat at `nowMs` into `this.beat` (ms since it, its number): from the beatmap's
   * tempo grid, or, for a beatmap without one, from its notes. Read only.
   */
  private beatAt(nowMs: number): void {
    const { bpmX100, offsetMs, notes } = this.beatmap
    if (beatOnGrid(nowMs, bpmX100, offsetMs, this.beat)) return
    if (this.beatNote > 0 && notes[this.beatNote].tMs > nowMs) this.beatNote = 0
    while (this.beatNote + 1 < notes.length && notes[this.beatNote + 1].tMs <= nowMs) this.beatNote++
    this.beat[0] = notes.length ? nowMs - notes[this.beatNote].tMs : -1
    this.beat[1] = this.beatNote
  }

  /**
   * On every beat of the song the field brightens a touch (the lanes' colours, in render) and
   * the screen's edges light up, the first beat of each bar the most. From the beatmap's
   * timing; full effects only. In a fever the background's own colour takes the field's place.
   */
  private drawBeat(nowMs: number): void {
    if (!this.motion || nowMs < 0) {
      this.screenEdges[0].visible = this.screenEdges[1].visible = false
      this.beatShown = 0
      return
    }
    this.beatAt(nowMs)
    const pulse = beatPulse(this.beat[0]) * beatAccent(this.beat[1])
    const edge = 0.42 * pulse
    for (let side = 0; side < 2; side++) {
      this.screenEdges[side].visible = edge >= EDGE_MIN_ALPHA
      this.screenEdges[side].alpha = edge
    }
    this.beatShown = pulse
  }

  /** After a miss the screen's edges flash red and the missed note's lane darkens. Full effects only. */
  private drawMiss(nowMs: number): void {
    const red = this.motion ? missEdge(nowMs - this.missAt) : 0
    for (let side = 0; side < 4; side++) {
      this.missEdges[side].visible = red > 0
      this.missEdges[side].alpha = red
    }
    for (let lane = 0; lane < 4; lane++) {
      const shade = this.motion ? laneDark(nowMs - this.missLaneAt[lane]) : 0
      this.laneDarks[lane].visible = shade > 0
      this.laneDarks[lane].alpha = shade
    }
  }

  /**
   * The lanes' edges glow from 20 in a row, brighter on each beat; from 50, FEVER! and the
   * background takes a new colour on every beat, until a miss ends the combo. Full effects only.
   */
  private drawCombo(nowMs: number, combo: number): void {
    const on = this.motion
    const fever = on && combo >= FEVER_COMBO
    if (fever && !this.inFever) this.feverAt = nowMs
    if (!fever && this.inFever) this.feverEndAt = nowMs
    this.inFever = fever
    const glow = on ? comboGlow(combo) : 0
    const sinceEnd = nowMs - this.feverEndAt
    const fading = on && sinceEnd >= 0 && sinceEnd < 200
    if (glow <= 0 && !fever && !fading) {
      for (let edge = 0; edge <= 4; edge++) this.edgeGlows[edge].visible = false
      this.setInnerLines(INNER_LINES_REST, 0xffffff)
      this.setClear(BACKGROUND)
      this.feverText.alpha = 0
      return
    }
    this.beatAt(nowMs)
    const pulse = beatPulse(this.beat[0])
    const color = FEVER_COLORS[((this.beat[1] % 4) + 4) % 4]
    for (let edge = 0; edge <= 4; edge++) {
      const sprite = this.edgeGlows[edge]
      sprite.visible = glow > 0
      sprite.alpha = glow * (edge === 0 || edge === 4 ? 0.6 : 0.28) * (0.65 + 0.35 * pulse)
      sprite.tint = fever ? color : GLOW_COLOR
    }
    this.setInnerLines(INNER_LINES_REST + glow * 0.4 * (0.65 + 0.35 * pulse), glow > 0 ? (fever ? color : GLOW_COLOR) : 0xffffff)
    // The fever's colour, added to the background as a sprite in add blend would add it.
    this.setClear(fever ? addRgb(BACKGROUND, color, 0.07 + 0.09 * pulse) : BACKGROUND)
    const sign = this.feverText
    sign.tint = color
    if (fever) {
      sign.alpha = 1
      sign.scale.set(feverPop(nowMs - this.feverAt) * (1 + 0.08 * pulse))
    } else {
      sign.alpha = fading ? 1 - sinceEnd / 200 : 0
    }
  }

  /** The lines between the lanes at `alpha`, in `tint`. */
  private setInnerLines(alpha: number, tint: number): void {
    if (alpha !== this.innerLinesShown) this.innerLines.alpha = (this.innerLinesShown = alpha) / INNER_LINES_DRAWN
    if (tint !== this.innerLines.tint) this.innerLines.tint = tint
  }

  /** The renderer's clear colour, the background under everything. */
  private setClear(color: number): void {
    if (color === this.clearShown) return
    this.clearShown = color
    this.app.renderer.background.color = color
  }

  /** Switches between full effects and the light set, from the next frame; the song goes on. */
  setMotion(on: boolean): void {
    this.motion = on
    this.juice.setMotion(on)
  }

  /** The boss has fallen: Minty throws its arms up. */
  cheer(nowMs: number): void {
    this.mintyCues.cheerAt = nowMs
  }

  /**
   * Where Minty stands. Beside the field when the screen leaves room there (a desktop, a
   * projector, a phone held sideways), on the level of the receptors; on a phone held upright,
   * in the strip under the receptors, low enough that even its highest jump stays clear of
   * them. Nowhere at all if neither has room: it never covers a note or a receptor.
   */
  private placeMinty(width: number, height: number): void {
    const { left, hitY, unit } = this
    const bottom = hitY + 14 * unit
    // Clear of the field's edge glow (44 px wide, half of it outside the field).
    const gutter = left - 24 * unit
    for (const pixel of this.wide ? [Math.max(4, Math.round(5 * unit)), 3] : [3, 2]) {
      const size = MINTY_SIZE * pixel
      // Its tallest moment: a jump's height and a lean, over its own height.
      const reach = size + (MINTY_JUMP_PX + 1) * pixel
      if (gutter >= size + 16) {
        this.mintyPixel = pixel
        this.mintyX = gutter - 8 - size / 2
        this.mintyFeet = bottom
        return
      }
      if (height - bottom >= reach + 16) {
        this.mintyPixel = pixel
        this.mintyX = width / 2
        this.mintyFeet = height - 6
        return
      }
    }
    this.mintyPixel = 0
  }

  /** Minty this frame: its pose, and its sway, jump, shiver or dance. Full effects only. */
  private drawMinty(nowMs: number): void {
    const pixel = this.mintyPixel
    const sprite = this.minty
    if (!this.motion || pixel === 0 || nowMs < -2000) {
      sprite.visible = false
      return
    }
    this.beatAt(nowMs)
    const cues = this.mintyCues
    const period = this.beatmap.bpmX100 > 0 ? 6_000_000 / this.beatmap.bpmX100 : 500
    cues.fever = this.inFever
    cues.beat = this.beat[1]
    cues.sinceBeatMs = this.beat[0]
    cues.beatPhase = Math.min(1, Math.max(0, this.beat[0] / period))
    const frame = this.mintyFrame
    mintyAt(nowMs, cues, frame)
    sprite.visible = true
    sprite.texture = this.mintyLooks[frame.pose]
    // The picture's last two rows are empty: its feet are two pixels up from its bottom.
    sprite.position.set(this.mintyX + frame.dx * pixel, this.mintyFeet + 2 * pixel + frame.dy * pixel)
    sprite.rotation = frame.rotation
    sprite.scale.set(pixel * (1 + (1 - frame.squash) * 0.5), pixel * frame.squash)
  }

  /** What the extra effects are showing now; for the end-to-end test. */
  flair(): {
    fever: boolean
    glow: number
    beat: number
    beatNumber: number
    missRed: number
    minty: { visible: boolean; pose: MintyPose; left: number; right: number; top: number; bottom: number }
    field: { left: number; right: number; receptorsBottom: number; width: number; height: number }
  } {
    const pixel = this.mintyPixel
    const size = MINTY_SIZE * pixel
    return {
      // The space Minty can take at its highest jump and widest lean, in canvas pixels.
      minty: {
        visible: this.minty.visible,
        pose: this.mintyFrame.pose,
        left: this.mintyX - size / 2 - 2 * pixel,
        right: this.mintyX + size / 2 + 2 * pixel,
        top: this.mintyFeet - (MINTY_SIZE - 2 + MINTY_JUMP_PX + 1) * pixel,
        bottom: this.mintyFeet + 2 * pixel,
      },
      field: { left: this.left, right: this.left + this.laneWidth * 4, receptorsBottom: this.hitY + 14 * this.unit, width: this.width, height: this.height },
      fever: this.inFever,
      glow: this.edgeGlows[0].visible ? this.edgeGlows[0].alpha : 0,
      beat: this.beatShown,
      beatNumber: this.beat[1],
      missRed: this.missEdges[0].visible ? this.missEdges[0].alpha : 0,
    }
  }

  /**
   * Before the first note: a big key cap over every lane (D F J K, or "tap" on a touch
   * screen) so a first-time player sees what to press. `sinceTickMs`: time since the last
   * countdown tick, for the pulse.
   */
  private drawGuide(nowMs: number, sinceTickMs: number): void {
    const g = this.guide.clear()
    const alpha = nowMs < 0 ? 1 : Math.max(0, 1 - nowMs / GUIDE_FADE_MS)
    for (const label of this.guideLabels) label.alpha = alpha
    if (alpha <= 0) return
    const { left, laneWidth, hitY } = this
    const pulse = this.motion ? 1 + 0.12 * Math.max(0, 1 - Math.max(0, sinceTickMs) / 200) : 1
    const size = laneWidth * 0.6 * pulse
    for (let lane = 0; lane < 4; lane++) {
      const cx = left + lane * laneWidth + laneWidth / 2
      const cy = hitY - laneWidth * 0.95
      g.roundRect(cx - size / 2, cy - size / 2, size, size, size * 0.14)
        .fill({ color: BACKGROUND, alpha: 0.9 * alpha })
        .stroke({ width: Math.max(3, laneWidth * 0.035), color: LANE_COLORS[lane], alpha })
      // An arrow from the key down to the line it belongs to.
      const tip = hitY - laneWidth * 0.22
      g.poly([cx - laneWidth * 0.09, tip - laneWidth * 0.14, cx + laneWidth * 0.09, tip - laneWidth * 0.14, cx, tip]).fill({ color: LANE_COLORS[lane], alpha: 0.8 * alpha })
      this.guideLabels[lane].scale.set(pulse)
    }
  }

  /**
   * The song's spectrum as bars rising from the bottom on both sides of the playfield. It
   * stops short of the lanes, so notes are always read against a plain field.
   */
  private drawSpectrum(): void {
    const g = this.spectrum.clear()
    const bins = this.bins
    if (!this.wide || !this.motion || !bins) return
    const { left, laneWidth, height, width } = this
    const side = left - 34
    const step = side / SPECTRUM_BARS
    const right = left + laneWidth * 4 + 34
    for (let i = 0; i < SPECTRUM_BARS; i++) {
      // Low notes next to the playfield, high notes at the screen edges; the top bins of
      // most music are empty, so the bars read only the lower two thirds.
      const bin = Math.min(bins.length - 1, 1 + Math.floor((i / SPECTRUM_BARS) ** 1.5 * bins.length * 0.66))
      const level = (bins[bin] / 255) ** 1.6
      if (level < 0.02) continue
      const h = Math.round((level * height * 0.5) / 14) * 14
      const color = LANE_COLORS[i % 2 ? 1 : 0]
      g.rect(left - 34 - (i + 1) * step + 3, height - h, step - 6, h).fill({ color, alpha: 0.2 })
      g.rect(right + i * step + 3, height - h, step - 6, h).fill({ color, alpha: 0.2 })
      g.rect(left - 34 - (i + 1) * step + 3, height - h, step - 6, 4).fill({ color, alpha: 0.55 })
      g.rect(right + i * step + 3, height - h, step - 6, 4).fill({ color, alpha: 0.55 })
    }
    // Dark lines across the bars cut them into blocks, like a hardware level meter.
    for (let y = height - 14; y > height * 0.48; y -= 14) {
      g.rect(0, y, side, 3).fill({ color: BACKGROUND, alpha: 1 })
      g.rect(right, y, width - right, 3).fill({ color: BACKGROUND, alpha: 1 })
    }
  }

  destroy(): void {
    this.app.destroy(true, { children: true })
  }
}
