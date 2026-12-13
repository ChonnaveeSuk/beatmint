/**
 * How the play screen's extra effects move, as pure functions of time. Display only: nothing
 * here is read by the judge, the score, the input log or the replay, and no picture holds the
 * game still (no hit-stop): every curve runs while the notes keep falling.
 *
 * `full` is the "ลูกเล่น: เต็ม" setting; without it each effect is a light version or none.
 */

// ---- a hit

/** The receptor squashes on a hit and springs back in this long. */
export const SQUASH_MS = 240
/** The ring a hit throws out from the receptor lives this long. */
export const RING_MS = 320
/** The whole lane flashes this long. */
export const LANE_FLASH_MS = 100
/** Rings on screen at once, at most; the oldest is reused. */
export const RING_POOL = 8

/**
 * The receptor's height as a share of its own (1 at rest): squashed to 0.78 at the hit,
 * a little over 1 on the way back, settled by `SQUASH_MS`. Light: a small dip only.
 */
export function receptorSquash(ageMs: number, full: boolean): number {
  if (!(ageMs >= 0 && ageMs < SQUASH_MS)) return 1
  const depth = full ? 0.22 : 0.08
  return 1 - depth * Math.exp(-ageMs / 70) * Math.cos((2 * Math.PI * ageMs) / 180)
}

/** The ring's radius as a share of the lane's width and its alpha, into `into`; false once it is gone. */
export function ringAt(ageMs: number, full: boolean, into: Float32Array): boolean {
  const life = full ? RING_MS : RING_MS * 0.7
  if (!(ageMs >= 0 && ageMs < life)) return false
  const progress = ageMs / life
  const out = 1 - (1 - progress) ** 3
  into[0] = 0.25 + out * (full ? 0.65 : 0.3)
  into[1] = (1 - progress) ** 1.5 * (full ? 1 : 0.45)
  return true
}

/** The lane's flash: alpha of a light laid over the whole lane, 0 once it is over. */
export function laneFlash(ageMs: number, full: boolean): number {
  if (!(ageMs >= 0 && ageMs < LANE_FLASH_MS)) return 0
  const fade = 1 - ageMs / LANE_FLASH_MS
  return (full ? 0.3 : 0.1) * fade * fade
}

/** Size of each grade's word against PERFECT's: PERFECT is the biggest. */
export const GRADE_SIZE = [1, 0.85, 0.75, 0.8]

/**
 * The grade word's scale against its own size: it grows to 1.35 in 50 ms and settles with a
 * bounce. Light: a small pop.
 */
export function gradePop(ageMs: number, full: boolean): number {
  if (ageMs < 0) return 1
  if (!full) return 1 + 0.12 * Math.max(0, 1 - ageMs / 110)
  if (ageMs < 50) {
    const t = ageMs / 50
    return 0.6 + 0.75 * (1 - (1 - t) * (1 - t))
  }
  const t = ageMs - 50
  return 1 + 0.35 * Math.exp(-t / 60) * Math.cos((2 * Math.PI * t) / 170)
}

/** How far the grade word has hopped up, in px at the 120 px lane: two small bounces. */
export function gradeHop(ageMs: number, full: boolean): number {
  if (!full || !(ageMs >= 0 && ageMs < 420)) return 0
  return 14 * Math.abs(Math.sin((Math.PI * ageMs) / 140)) * Math.exp(-ageMs / 110)
}

// ---- the beat (read from the beatmap, never written)

/**
 * Where `nowMs` falls in the song's beat grid (the beatmap's tempo and first beat): writes the
 * ms since the last beat and that beat's number into `into`. False when the beatmap has no
 * tempo; the caller then takes its beats from the notes.
 */
export function beatOnGrid(nowMs: number, bpmX100: number, offsetMs: number, into: Float64Array): boolean {
  if (!(bpmX100 > 0)) return false
  const period = 6_000_000 / bpmX100
  const beat = Math.floor((nowMs - offsetMs) / period)
  into[0] = nowMs - (offsetMs + beat * period)
  into[1] = beat
  return true
}

/** A beat's light: 1 on the beat, mostly gone 250 ms later. */
export function beatPulse(sinceBeatMs: number): number {
  return sinceBeatMs >= 0 ? Math.exp(-sinceBeatMs / 110) : 0
}

// ---- the combo

/** From this many in a row the lanes' edges glow. */
export const GLOW_COMBO = 20
/** From this many in a row: FEVER!, until the next miss. */
export const FEVER_COMBO = 50

/** How bright the lanes' edges glow for a combo: nothing under 20, growing to full at 50. */
export function comboGlow(combo: number): number {
  if (combo < GLOW_COMBO) return 0
  return Math.min(1, 0.45 + (0.55 * (combo - GLOW_COMBO)) / (FEVER_COMBO - GLOW_COMBO))
}

/** The FEVER! sign's scale `ageMs` after the fever started: in big, then at rest. */
export function feverPop(ageMs: number): number {
  if (!(ageMs >= 0)) return 1
  return 1 + 0.8 * Math.exp(-ageMs / 90)
}

/** The first beat of every bar of four is the strongest; the others pulse at this share of it. */
export function beatAccent(beat: number): number {
  return ((beat % 4) + 4) % 4 === 0 ? 1 : 0.55
}

// ---- a miss

/** The screen's edges flash red this long. */
export const MISS_EDGE_MS = 260
/** The missed note's lane stays dark this long. */
export const LANE_DARK_MS = 150

/** Alpha of the red at the screen's edges `ageMs` after a miss. */
export function missEdge(ageMs: number): number {
  if (!(ageMs >= 0 && ageMs < MISS_EDGE_MS)) return 0
  const fade = 1 - ageMs / MISS_EDGE_MS
  return 0.6 * fade * fade
}

/**
 * Alpha of the shade over the missed note's lane. Light enough that a note coming down the
 * same lane in those 150 ms is still plain to see.
 */
export function laneDark(ageMs: number): number {
  if (!(ageMs >= 0 && ageMs < LANE_DARK_MS)) return 0
  return 0.42 * (1 - ageMs / LANE_DARK_MS)
}

/**
 * `base` with `amount` of `color` added to it, channel by channel (0xRRGGBB), as a sprite of
 * `color` in add blend at alpha `amount` would show over `base`.
 */
export function addRgb(base: number, color: number, amount: number): number {
  const channel = (shift: number) => Math.min(255, Math.round(((base >> shift) & 255) + ((color >> shift) & 255) * amount))
  return (channel(16) << 16) | (channel(8) << 8) | channel(0)
}
