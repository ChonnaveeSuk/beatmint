import { Container, Sprite, Text, Texture } from 'pixi.js'
import type { BossSprite } from '../boss'

/**
 * What a hit looks like on top of the playfield: sparks from the receptor, the damage the
 * boss took, and the boss bursting into its own pixels when it falls. Display only: nothing
 * here is read by the judge, and everything is drawn from the song time like the notes.
 *
 * Nothing is created while a song plays. Sparks and pixels live in pools of fixed size made
 * when the stage is built; when every slot is busy the oldest particle is reused, so the
 * number on screen never passes the pool's size however fast the notes come.
 */

/** Sparks on screen at once, at most. A perfect hit makes 10. */
export const SPARK_POOL = 96
/** One particle per pixel of the boss (16 x 16). */
export const PIXEL_POOL = 256
/** Damage numbers of each value on screen at once, at most. */
const NUMBERS_PER_VALUE = 4

export interface ParticleSpec {
  x: number
  y: number
  /** Velocity in px/s. */
  vx: number
  vy: number
  /** px/s², downward. */
  gravity: number
  size: number
  lifeMs: number
  color: number
}

/**
 * Particles in flat arrays, positioned as a pure function of their age: no per-frame state,
 * so a paused game or a dropped frame shows exactly where each one should be.
 */
export class ParticlePool {
  readonly cap: number
  private readonly x: Float32Array
  private readonly y: Float32Array
  private readonly vx: Float32Array
  private readonly vy: Float32Array
  private readonly gravity: Float32Array
  private readonly size: Float32Array
  private readonly life: Float32Array
  private readonly born: Float64Array
  readonly color: Uint32Array
  private next = 0

  constructor(cap: number) {
    this.cap = cap
    this.x = new Float32Array(cap)
    this.y = new Float32Array(cap)
    this.vx = new Float32Array(cap)
    this.vy = new Float32Array(cap)
    this.gravity = new Float32Array(cap)
    this.size = new Float32Array(cap)
    this.life = new Float32Array(cap)
    this.born = new Float64Array(cap).fill(-Infinity)
    this.color = new Uint32Array(cap)
  }

  /** Takes the next slot, the oldest one when all are busy. Returns its index. */
  spawn(spec: ParticleSpec, nowMs: number): number {
    const i = this.next
    this.next = (this.next + 1) % this.cap
    this.x[i] = spec.x
    this.y[i] = spec.y
    this.vx[i] = spec.vx
    this.vy[i] = spec.vy
    this.gravity[i] = spec.gravity
    this.size[i] = spec.size
    this.life[i] = spec.lifeMs
    this.born[i] = nowMs
    this.color[i] = spec.color
    return i
  }

  isLive(i: number, nowMs: number): boolean {
    const age = nowMs - this.born[i]
    return age >= 0 && age < this.life[i]
  }

  liveCount(nowMs: number): number {
    let live = 0
    for (let i = 0; i < this.cap; i++) if (this.isLive(i, nowMs)) live++
    return live
  }

  /**
   * Where particle `i` is at `nowMs`, written into `into` as [x, y, alpha, size]; false when
   * it is not alive. It falls under gravity, shrinks to 40 % and fades over its life.
   */
  at(i: number, nowMs: number, into: Float32Array): boolean {
    const age = nowMs - this.born[i]
    if (!(age >= 0 && age < this.life[i])) return false
    const t = age / 1000
    const progress = age / this.life[i]
    into[0] = this.x[i] + this.vx[i] * t
    into[1] = this.y[i] + this.vy[i] * t + 0.5 * this.gravity[i] * t * t
    into[2] = 1 - progress * progress
    into[3] = this.size[i] * (1 - 0.6 * progress)
    return true
  }
}

export interface SparkSpec {
  count: number
  /** px/s at the 120 px lane the field was drawn for. */
  speed: number
  size: number
  lifeMs: number
}

/** Bigger, faster and more sparks the better the hit. With reduced motion: a few, barely moving. */
export function sparkSpec(grade: number, motion: boolean): SparkSpec {
  const spec = [
    { count: 14, speed: 480, size: 10, lifeMs: 400 },
    { count: 10, speed: 380, size: 8, lifeMs: 340 },
    { count: 6, speed: 290, size: 6, lifeMs: 280 },
  ][grade] ?? { count: 0, speed: 0, size: 0, lifeMs: 0 }
  return motion ? spec : { ...spec, count: Math.ceil(spec.count / 3), speed: spec.speed * 0.3 }
}

/** `#rrggbb` or `hsl(h s% l%)` (as boss.ts writes its palette) as a number Pixi can tint with. */
export function cssColor(css: string): number {
  const hex = /^#([0-9a-f]{6})$/i.exec(css)
  if (hex) return parseInt(hex[1], 16)
  const hsl = /^hsl\(\s*([\d.]+)[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*\)$/i.exec(css)
  if (!hsl) return 0xffffff
  const h = Number(hsl[1]) % 360
  const s = Number(hsl[2]) / 100
  const l = Number(hsl[3]) / 100
  const a = s * Math.min(l, 1 - l)
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return (channel(0) << 16) | (channel(8) << 8) | channel(4)
}

/** Colours this dark are the sprite's outline and pupils: on the dark field they would read as holes. */
function tooDark(color: number): boolean {
  return ((color >> 16) & 255) + ((color >> 8) & 255) + (color & 255) < 60
}

/** A small seeded random source, so the same hit always throws the same sparks. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 4294967296)
}

/** The particles of the boss bursting: one per coloured pixel, flung out from its middle. */
export function explosionSpecs(sprite: BossSprite, rect: { x: number; y: number; width: number; height: number }): ParticleSpec[] {
  const random = seeded(sprite.cells.length * 7919 + sprite.cells.reduce((sum, cell, i) => sum + cell * i, 0))
  const colors = sprite.palette.map((css) => (css ? cssColor(css) : 0))
  const cell = rect.width / sprite.size
  // A little bigger than the pixels they were, so a 56 px boss on a phone still bursts
  // into something you can see.
  const size = Math.max(5, cell * 1.6)
  const middle = (sprite.size - 1) / 2
  const specs: ParticleSpec[] = []
  for (let y = 0; y < sprite.size; y++) {
    for (let x = 0; x < sprite.size; x++) {
      const value = sprite.cells[y * sprite.size + x]
      if (!value || tooDark(colors[value])) continue
      const dx = x - middle + (random() - 0.5)
      const dy = y - middle + (random() - 0.5)
      const length = Math.hypot(dx, dy) || 1
      const speed = 160 + random() * 300
      specs.push({
        x: rect.x + (x + 0.5) * cell,
        y: rect.y + (y + 0.5) * (rect.height / sprite.size),
        vx: (dx / length) * speed,
        vy: (dy / length) * speed - 180,
        gravity: 650,
        size,
        lifeMs: 1000 + random() * 500,
        color: colors[value],
      })
    }
  }
  return specs
}

interface FloatingNumber {
  text: Text
  born: number
  x: number
  y: number
}

/** The Pixi side: sprites for the pools and a few ready-made damage numbers. */
export class Effects {
  readonly layer = new Container()
  private readonly sparks = new ParticlePool(SPARK_POOL)
  private readonly sparkSprites: Sprite[] = []
  private readonly pixels = new ParticlePool(PIXEL_POOL)
  private readonly pixelSprites: Sprite[] = []
  private readonly numbers = new Map<number, FloatingNumber[]>()
  private readonly nextNumber = new Map<number, number>()
  private motion: boolean
  private readonly random = seeded(2024)
  private readonly point = new Float32Array(4)
  private pixelsLiveUntil = -Infinity
  private readonly tints = new Map<Sprite, number>()
  private warmed = false
  private pixelsHidden = false

  /** `damageText(value)` makes a Text showing `-value`; called here, once per pooled number. */
  constructor(motion: boolean, damageValues: readonly number[], damageText: (value: number) => Text) {
    this.motion = motion
    const sparkLayer = new Container()
    const pixelLayer = new Container()
    const numberLayer = new Container()
    this.layer.addChild(pixelLayer, sparkLayer, numberLayer)
    const square = (layer: Container, blend: 'add' | 'normal') => {
      const sprite = new Sprite(Texture.WHITE)
      sprite.anchor.set(0.5)
      sprite.visible = false
      sprite.blendMode = blend
      layer.addChild(sprite)
      return sprite
    }
    for (let i = 0; i < SPARK_POOL; i++) this.sparkSprites.push(square(sparkLayer, 'add'))
    for (let i = 0; i < PIXEL_POOL; i++) this.pixelSprites.push(square(pixelLayer, 'normal'))
    for (const value of damageValues) {
      const pool: FloatingNumber[] = []
      for (let i = 0; i < NUMBERS_PER_VALUE; i++) {
        const text = damageText(value)
        text.visible = false
        numberLayer.addChild(text)
        pool.push({ text, born: -Infinity, x: 0, y: 0 })
      }
      this.numbers.set(value, pool)
      this.nextNumber.set(value, 0)
    }
  }

  /** Full motion or the light set, from the next spark on. */
  setMotion(on: boolean): void {
    this.motion = on
  }

  /** Sparks bursting up and out of a receptor centred at (x, y), in `color`, sized by `grade`. */
  spark(x: number, y: number, grade: number, color: number, nowMs: number, unit: number): void {
    const spec = sparkSpec(grade, this.motion)
    for (let n = 0; n < spec.count; n++) {
      // Spread over the upper half, a little past level on each side, with some jitter.
      const angle = Math.PI * (1.08 + (0.84 * (n + this.random())) / spec.count)
      const speed = spec.speed * unit * (0.55 + 0.45 * this.random())
      this.sparks.spawn(
        {
          x: x + (this.random() - 0.5) * 30 * unit,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          gravity: (this.motion ? 900 : 0) * unit,
          size: spec.size * unit * (0.7 + 0.6 * this.random()),
          lifeMs: spec.lifeMs,
          // A perfect hit has some white in it.
          color: grade === 0 && n % 3 === 0 ? 0xffffff : color,
        },
        nowMs,
      )
    }
  }

  /** `-value` rises from (x, y) and fades. Only values given to the constructor are shown. */
  damage(value: number, x: number, y: number, nowMs: number): void {
    const pool = this.numbers.get(value)
    if (!pool) return
    const index = this.nextNumber.get(value) ?? 0
    this.nextNumber.set(value, (index + 1) % pool.length)
    Object.assign(pool[index], { born: nowMs, x, y })
  }

  /** The boss bursts into its pixels from where it is drawn (`rect`, in stage coordinates). */
  explode(sprite: BossSprite, rect: { x: number; y: number; width: number; height: number }, nowMs: number): void {
    for (const spec of explosionSpecs(sprite, rect)) {
      this.pixels.spawn(spec, nowMs)
      this.pixelsLiveUntil = Math.max(this.pixelsLiveUntil, nowMs + spec.lifeMs)
    }
  }

  /** Particles alive now, for tests and the frame budget. */
  live(nowMs: number): { sparks: number; pixels: number } {
    return { sparks: this.sparks.liveCount(nowMs), pixels: this.pixels.liveCount(nowMs) }
  }

  render(nowMs: number, unit: number): void {
    // The first frame draws every sprite and number once, unseen, during the lead-in: the
    // numbers' textures are made and uploaded then, not on the first hit of the song.
    if (!this.warmed) {
      this.warmed = true
      for (const sprite of [...this.sparkSprites, ...this.pixelSprites]) Object.assign(sprite, { visible: true, alpha: 0 })
      for (const pool of this.numbers.values()) for (const number of pool) Object.assign(number.text, { visible: true, alpha: 0 })
      return
    }
    this.draw(this.sparks, this.sparkSprites, nowMs)
    // The pixel pool sits idle all song long but for one burst: skip it until then.
    if (nowMs < this.pixelsLiveUntil + 50 || !this.pixelsHidden) {
      this.draw(this.pixels, this.pixelSprites, nowMs)
      this.pixelsHidden = true
    }
    for (const pool of this.numbers.values()) {
      for (const number of pool) {
        const age = nowMs - number.born
        const live = age >= 0 && age < 650
        number.text.visible = live
        if (!live) continue
        const rise = this.motion ? 70 * unit * (1 - (1 - age / 650) ** 2) : 0
        number.text.position.set(number.x, number.y - rise)
        number.text.alpha = age < 390 ? 1 : 1 - (age - 390) / 260
        number.text.scale.set(unit * (this.motion ? 1 + 0.35 * Math.max(0, 1 - age / 120) : 1))
      }
    }
  }

  private draw(pool: ParticlePool, sprites: Sprite[], nowMs: number): void {
    const point = this.point
    for (let i = 0; i < pool.cap; i++) {
      const sprite = sprites[i]
      if (!pool.at(i, nowMs, point)) {
        if (sprite.visible) sprite.visible = false
        continue
      }
      sprite.visible = true
      sprite.position.set(point[0], point[1])
      sprite.alpha = point[2]
      sprite.scale.set(point[3])
      // The tint only changes when a slot is reused.
      if (this.tints.get(sprite) !== pool.color[i]) {
        sprite.tint = pool.color[i]
        this.tints.set(sprite, pool.color[i])
      }
    }
  }
}
