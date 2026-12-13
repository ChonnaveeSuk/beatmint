/**
 * The boss of a level: its looks, its name and the state of the fight. Pure functions of
 * the level's hash and of what the judge reports; nothing here touches the DOM or PixiJS.
 */

/** Side of the sprite grid, in cells. */
export const SPRITE_SIZE = 16

export interface BossSprite {
  size: number
  /** Row by row; 0 is empty, any other value is an index into `palette`. */
  cells: Uint8Array
  /** CSS colours; index 0 is unused. 1 outline, 2 body, 3 shade, 4 accent, 5 eye white, 6 pupil. */
  palette: string[]
}

/** A small deterministic random source (mulberry32) seeded from a level hash or any other text. */
export function seededRandom(seed: string): () => number {
  let state = 0x9e3779b9
  for (let i = 0; i < seed.length; i++) state = Math.imul(state ^ seed.charCodeAt(i), 0x85ebca6b) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Pixel art made from nothing but the seed: a mirrored blob with eyes, horns or ears, and
 * feet. No picture is loaded and no existing character is copied; two levels with
 * different hashes get different creatures, and the same level always gets the same one.
 */
export function bossSprite(seed: string): BossSprite {
  const random = seededRandom(seed)
  const size = SPRITE_SIZE
  const half = size / 2
  const body = new Uint8Array(size * size)
  const at = (x: number, y: number) => y * size + x
  const set = (x: number, y: number, value: number) => {
    if (x < 0 || x >= half || y < 0 || y >= size) return
    body[at(x, y)] = value
    body[at(size - 1 - x, y)] = value
  }

  // Body: an ellipse whose width changes from row to row, so no two are the same shape.
  const top = 3 + Math.floor(random() * 2)
  const bottom = 12 + Math.floor(random() * 2)
  const widest = 4.2 + random() * 2.3
  const pinch = random() * 0.5
  for (let y = top; y <= bottom; y++) {
    const position = (y - top) / (bottom - top)
    const bulge = Math.sin(Math.PI * (0.12 + position * 0.82))
    const reach = Math.max(1.5, widest * (bulge * (1 - pinch) + pinch) + (random() - 0.5) * 1.1)
    for (let x = 0; x < half; x++) {
      if (half - 0.5 - x <= reach) set(x, y, position > 0.62 && random() < 0.55 ? 3 : 2)
    }
  }
  // Horns, ears or antennae above the head.
  const crest = Math.floor(random() * 3)
  const crestX = half - 2 - Math.floor(random() * 3)
  for (let step = 1; step <= 1 + crest; step++) set(Math.max(0, crestX - (crest === 2 ? step - 1 : 0)), top - step, step === 1 + crest ? 4 : 2)
  // Feet.
  const footX = half - 2 - Math.floor(random() * 2)
  set(footX, bottom + 1, 3)
  if (random() < 0.6) set(footX - 1, bottom + 1, 3)
  // Markings.
  for (let spot = 0; spot < 3; spot++) {
    const x = Math.floor(random() * half)
    const y = top + 5 + Math.floor(random() * Math.max(1, bottom - top - 5))
    if (body[at(x, y)]) set(x, y, 4)
  }
  // Eyes: always there, always looking forward.
  const eyeY = top + 2 + Math.floor(random() * 2)
  const eyeX = half - 2 - Math.floor(random() * 2)
  set(eyeX, eyeY, 5)
  set(eyeX, eyeY + 1, 6)
  if (random() < 0.5) set(eyeX - 1, eyeY, 5)
  // A mouth across the middle.
  const mouthY = Math.min(bottom - 1, eyeY + 3 + Math.floor(random() * 2))
  for (let x = half - 1 - Math.floor(random() * 2); x < half; x++) set(x, mouthY, 1)

  // A dark outline on every empty cell that touches the creature.
  const cells = body.slice()
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (body[at(x, y)]) continue
      const touches = [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ].some(([nx, ny]) => nx >= 0 && nx < size && ny >= 0 && ny < size && body[at(nx, ny)] !== 0)
      if (touches) cells[at(x, y)] = 1
    }
  }

  const hue = Math.floor(random() * 360)
  const accent = (hue + 150 + Math.floor(random() * 90)) % 360
  const palette = ['', '#05030f', `hsl(${hue} 78% 58%)`, `hsl(${hue} 70% 40%)`, `hsl(${accent} 90% 62%)`, '#ffffff', '#05030f']
  return { size, cells, palette }
}

/** Paints a sprite onto a canvas, one canvas pixel per cell; CSS scales it up without smoothing. */
/** The same boss in reds: what it looks like for a moment when a hit lands. */
export function hurtSprite(sprite: BossSprite): BossSprite {
  return { ...sprite, palette: sprite.palette.map((colour, index) => (index === 0 ? colour : index === 1 ? '#4a0010' : index === 5 ? '#ffd6dc' : index === 6 ? '#2a0008' : '#ff2140')) }
}

export function drawSprite(canvas: HTMLCanvasElement, sprite: BossSprite): void {
  canvas.width = sprite.size
  canvas.height = sprite.size
  const context = canvas.getContext('2d')
  if (!context) return
  context.clearRect(0, 0, sprite.size, sprite.size)
  for (let y = 0; y < sprite.size; y++) {
    for (let x = 0; x < sprite.size; x++) {
      const cell = sprite.cells[y * sprite.size + x]
      if (!cell) continue
      context.fillStyle = sprite.palette[cell]
      context.fillRect(x, y, 1, 1)
    }
  }
}

const NAME_HEADS = ['จอมเคาะ', 'เจ้าจังหวะ', 'ราชาเบส', 'ตัวตึง', 'จ้าวกลอง', 'นายบีต', 'เทพซินธ์', 'ขาโยก']
const NAME_TAILS = ['สายฟ้า', 'นีออน', 'เที่ยงคืน', 'ไม่หลับ', 'ร้อยคอมโบ', 'หลุดจังหวะ', 'ลำโพงแตก', 'พันโน้ต']

/** A playful name from the seed, for levels whose boss was not given one. */
export function bossName(seed: string): string {
  const random = seededRandom(`name:${seed}`)
  const head = NAME_HEADS[Math.floor(random() * NAME_HEADS.length)]
  const tail = NAME_TAILS[Math.floor(random() * NAME_TAILS.length)]
  return `${head}${tail}`
}

/** The four moments a boss speaks. */
export type BossLine = 'opening' | 'half' | 'victory' | 'defeat'

/** A level's boss as the server keeps it (song `done` event, level metadata). */
export interface BossData {
  name: string
  personality: string
  lines: Record<BossLine, string>
  /** True when it is one of the server's built-in bosses, not written by the language model. */
  fallback?: boolean
  /** The lines that have a recorded voice. */
  voiced?: BossLine[]
}

/** The boss as the game screen uses it. */
export interface BossCast {
  /** Absent for a level with no boss of its own: a name is made from the level's hash. */
  name?: string
  personality?: string
  lines: Record<BossLine, string>
  /** Where each recorded line can be fetched. */
  voice: Partial<Record<BossLine, string>>
  /** Set in a raid: the shared hit points and the damage the party had done when this run began. */
  raid?: { maxHp: number; damage: number }
}

/** What a boss says in a level that has no boss of its own (a local file, the demo track). */
export const HOUSE_LINES: Record<BossLine, string> = {
  opening: 'มาแล้วเหรอ ลองดูสิว่านิ้วเจ้าจะตามจังหวะข้าทันไหม',
  half: 'โอ๊ย พลังหายไปครึ่งหนึ่งแล้ว เบามือหน่อยได้ไหม',
  victory: 'ฮ่า ๆ รอบนี้ข้าชนะ ซ้อมนิ้วแล้วกลับมาแก้มือนะ',
  defeat: 'ยอมแล้ว ๆ นิ้วพวกเจ้าไวเกินไป ข้าขอกลับไปซ้อมก่อน',
}

const BOSS_LINES: BossLine[] = ['opening', 'half', 'victory', 'defeat']

/**
 * `data` is what the server sent, if anything; `base` is where its voices live
 * (`/api/songs/<id>` or `/api/levels/<hash>`). Anything missing or misshapen falls back to
 * the house lines, so a fight always has something to say.
 */
export function castBoss(data: BossData | null | undefined, base: string | null): BossCast {
  const usable = !!data && typeof data.name === 'string' && data.name.trim() !== '' && !!data.lines && BOSS_LINES.every((line) => typeof data.lines[line] === 'string' && data.lines[line].trim() !== '')
  if (!usable) return { lines: HOUSE_LINES, voice: {} }
  const voice: Partial<Record<BossLine, string>> = {}
  if (base) for (const line of data.voiced ?? []) if (BOSS_LINES.includes(line)) voice[line] = `${base}/boss-${line}.mp3`
  return { name: data.name, personality: data.personality || undefined, lines: data.lines, voice }
}

/** What the result screen says about the fight. */
export interface BossOutcome {
  name: string
  /** What the boss says about how it ended, and where its voice is. */
  line?: string
  voiceUrl?: string
  /** Set in a raid: what this run alone took off the shared boss. `damage` then includes the party's earlier damage. */
  own?: number
  /** The level hash the sprite and name were made from. */
  seed: string
  maxHp: number
  damage: number
  won: boolean
}

/** The boss's hit points during one run. */
export class BossFight {
  readonly maxHp: number
  private dealt: number
  private readonly before: number

  /** `already` is damage done before this run began: the rest of the party's, in a raid. */
  constructor(maxHp: number, already = 0) {
    this.maxHp = Math.max(1, Math.floor(maxHp))
    this.before = Math.max(0, Math.floor(already))
    this.dealt = this.before
  }

  /** What this run alone has done. */
  get own(): number {
    return this.dealt - this.before
  }

  /** Takes `damage` off the boss. Returns true when this is the blow that brings it down. */
  hit(damage: number): boolean {
    const before = this.defeated
    this.dealt += Math.max(0, damage)
    return !before && this.defeated
  }

  get damage(): number {
    return this.dealt
  }

  get hp(): number {
    return Math.max(0, this.maxHp - this.dealt)
  }

  /** Remaining hit points as a share of the full bar, 0 to 1. */
  get share(): number {
    return this.hp / this.maxHp
  }

  get defeated(): boolean {
    return this.dealt >= this.maxHp
  }

  outcome(seed: string, name: string, cast?: BossCast): BossOutcome {
    const line: BossLine = this.defeated ? 'defeat' : 'victory'
    // A raid that is not over has no winner yet: the boss keeps its gloating for later.
    const speaks = !cast?.raid || this.defeated
    return { name, seed, maxHp: this.maxHp, damage: this.dealt, won: this.defeated, line: speaks ? cast?.lines[line] : undefined, voiceUrl: speaks ? cast?.voice[line] : undefined, own: cast?.raid ? this.own : undefined }
  }
}

export interface RageSection {
  startMs: number
  endMs: number
}

/** The warning comes up this long before the rage phase (the engine's RAGE_WARNING_MS). */
export const RAGE_WARNING_MS = 1500

export type RageState = 'calm' | 'warning' | 'rage'

/** Where the song is relative to the boss's rage phase. */
export function rageState(nowMs: number, rage: RageSection | null | undefined): RageState {
  if (!rage) return 'calm'
  if (nowMs >= rage.startMs && nowMs < rage.endMs) return 'rage'
  if (nowMs >= rage.startMs - RAGE_WARNING_MS && nowMs < rage.startMs) return 'warning'
  return 'calm'
}

/** "6,500" for the HP read-out. */
export function formatHp(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}
