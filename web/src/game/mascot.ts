/**
 * Minty, BeatMint's mascot: a mint-green drop with a sprout and pink headphones, drawn here
 * pixel by pixel for this game (no borrowed character). It stands beside the lanes, never over
 * a note or a receptor, and moves with the song: it sways on the beat, jumps on a PERFECT,
 * flinches on a miss, dances through a fever and throws its arms up when the boss falls.
 * Display only, like every effect: drawn from the song time, read by nothing.
 */

/** Minty is this many pixels square. */
export const MINTY_SIZE = 16

/** Pixel colours by letter. '.' is see-through; the outline is worked out from the shape. */
export const MINTY_COLORS: Record<string, number> = {
  o: 0x0a2e26,
  m: 0x4ff0c0,
  l: 0xbfffe9,
  d: 0x1fae86,
  g: 0x7dff5a,
  h: 0xff3d81,
  e: 0x05030f,
  w: 0xffffff,
  c: 0xff9fc4,
}

export type MintyPose = 'idle' | 'jump' | 'flinch' | 'danceL' | 'danceR' | 'cheer'
export const MINTY_POSES: readonly MintyPose[] = ['idle', 'jump', 'flinch', 'danceL', 'danceR', 'cheer']

// The body, the same in every pose: a drop with a sprout, headphones over its head.
const BODY = [
  '......g..g......',
  '......gddg......',
  '.....hhhhhh.....',
  '....hmmmmmmh....',
  '...hmllmmmmmh...',
  '...hlmmmmmmmh...',
  '..hhmmmmmmmmhh..',
  '..hhmmmmmmmmhh..',
  '..hhmmmmmmmmhh..',
  '..mmmmmmmmmmmm..',
  '..mmmmmmmmmmmm..',
  '...mmmmllmmmm...',
  '....mmmmmmmm....',
  '....dd....dd....',
  '................',
  '................',
]

type Paint = [row: number, col: number, letter: string][]

const EYES_OPEN: Paint = [
  [6, 5, 'w'], [6, 6, 'e'], [7, 5, 'e'], [7, 6, 'e'], [8, 5, 'e'], [8, 6, 'e'],
  [6, 9, 'w'], [6, 10, 'e'], [7, 9, 'e'], [7, 10, 'e'], [8, 9, 'e'], [8, 10, 'e'],
]
const EYES_HAPPY: Paint = [
  [7, 4, 'e'], [6, 5, 'e'], [7, 6, 'e'],
  [7, 9, 'e'], [6, 10, 'e'], [7, 11, 'e'],
]
const EYES_SHUT: Paint = [
  [6, 5, 'e'], [7, 6, 'e'], [8, 5, 'e'],
  [6, 10, 'e'], [7, 9, 'e'], [8, 10, 'e'],
]
const CHEEKS: Paint = [[9, 4, 'c'], [9, 11, 'c']]
const SMILE: Paint = [[9, 6, 'e'], [10, 7, 'e'], [10, 8, 'e'], [9, 9, 'e']]
const MOUTH_OPEN: Paint = [[9, 6, 'e'], [9, 7, 'e'], [9, 8, 'e'], [9, 9, 'e'], [10, 7, 'c'], [10, 8, 'c']]
const MOUTH_OUCH: Paint = [[9, 7, 'e'], [9, 8, 'e'], [10, 7, 'e'], [10, 8, 'e']]
const ARM_LEFT_DOWN: Paint = [[9, 1, 'm'], [10, 1, 'm'], [11, 2, 'm']]
const ARM_RIGHT_DOWN: Paint = [[9, 14, 'm'], [10, 14, 'm'], [11, 13, 'm']]
const ARM_LEFT_UP: Paint = [[5, 2, 'm'], [4, 1, 'm'], [3, 1, 'm'], [2, 0, 'l']]
const ARM_RIGHT_UP: Paint = [[5, 13, 'm'], [4, 14, 'm'], [3, 14, 'm'], [2, 15, 'l']]
const ARMS_GUARD: Paint = [[7, 1, 'm'], [6, 1, 'm'], [5, 1, 'l'], [7, 14, 'm'], [6, 14, 'm'], [5, 14, 'l']]

const POSES: Record<MintyPose, Paint[]> = {
  idle: [EYES_OPEN, CHEEKS, SMILE, ARM_LEFT_DOWN, ARM_RIGHT_DOWN],
  jump: [EYES_OPEN, CHEEKS, MOUTH_OPEN, ARM_LEFT_UP, ARM_RIGHT_UP],
  flinch: [EYES_SHUT, MOUTH_OUCH, ARMS_GUARD],
  danceL: [EYES_HAPPY, CHEEKS, SMILE, ARM_LEFT_UP, ARM_RIGHT_DOWN],
  danceR: [EYES_HAPPY, CHEEKS, SMILE, ARM_LEFT_DOWN, ARM_RIGHT_UP],
  cheer: [EYES_HAPPY, CHEEKS, MOUTH_OPEN, ARM_LEFT_UP, ARM_RIGHT_UP],
}

/**
 * The pose as rows of letters, outline included: every see-through pixel next to a filled
 * one (up, down, left or right) becomes outline.
 */
export function mintyRows(pose: MintyPose): string[] {
  const grid = BODY.map((row) => row.split(''))
  for (const paint of POSES[pose]) for (const [row, col, letter] of paint) grid[row][col] = letter
  const filled = (row: number, col: number) => row >= 0 && row < MINTY_SIZE && col >= 0 && col < MINTY_SIZE && grid[row][col] !== '.' && grid[row][col] !== 'o'
  const outlined = grid.map((cells, row) =>
    cells.map((letter, col) => (letter === '.' && (filled(row - 1, col) || filled(row + 1, col) || filled(row, col - 1) || filled(row, col + 1)) ? 'o' : letter)),
  )
  return outlined.map((cells) => cells.join(''))
}

/** Draws a pose into a 16 x 16 canvas context, one canvas pixel per Minty pixel. */
export function paintMinty(context: CanvasRenderingContext2D, pose: MintyPose): void {
  context.clearRect(0, 0, MINTY_SIZE, MINTY_SIZE)
  mintyRows(pose).forEach((cells, row) => {
    for (let col = 0; col < MINTY_SIZE; col++) {
      const color = MINTY_COLORS[cells[col]]
      if (color === undefined) continue
      context.fillStyle = `#${color.toString(16).padStart(6, '0')}`
      context.fillRect(col, row, 1, 1)
    }
  })
}

// ---- how it moves

/** A PERFECT's jump, a miss's flinch and the cheer for a fallen boss last this long. */
export const MINTY_JUMP_MS = 300
export const MINTY_FLINCH_MS = 340
export const MINTY_CHEER_MS = 2600
/** The highest a jump goes, in Minty pixels; the cheer hops lower. */
export const MINTY_JUMP_PX = 5

/** What has happened lately, in song time (-Infinity for never), and where the beat is. */
export interface MintyCues {
  jumpAt: number
  missAt: number
  cheerAt: number
  fever: boolean
  /** The beat's number, ms since it began, and how far through it (0 to 1). */
  beat: number
  sinceBeatMs: number
  beatPhase: number
}

/** How Minty stands this frame; written in place, so a frame makes nothing new. Offsets in Minty pixels. */
export interface MintyFrame {
  pose: MintyPose
  dx: number
  dy: number
  rotation: number
  squash: number
}

export function newMintyCues(): MintyCues {
  return { jumpAt: -Infinity, missAt: -Infinity, cheerAt: -Infinity, fever: false, beat: 0, sinceBeatMs: -1, beatPhase: 0 }
}

/**
 * Minty at `nowMs`. The boss's fall beats everything (arms up and little hops), then a miss (a
 * flinch with a shiver), then a fever (dancing from one arm to the other on each beat, and
 * still jumping on a PERFECT), then a PERFECT's jump; otherwise it sways and bobs on the beat.
 */
export function mintyAt(nowMs: number, cues: MintyCues, into: MintyFrame): void {
  const sinceCheer = nowMs - cues.cheerAt
  const sinceMiss = nowMs - cues.missAt
  const sinceJump = nowMs - cues.jumpAt
  const pulse = cues.sinceBeatMs >= 0 ? Math.exp(-cues.sinceBeatMs / 110) : 0
  // +1 on one beat, -1 on the next, through zero between.
  const sway = Math.cos(Math.PI * (cues.beat + cues.beatPhase))
  const progress = sinceJump / MINTY_JUMP_MS
  const jump = progress >= 0 && progress < 1 ? 4 * progress * (1 - progress) * MINTY_JUMP_PX : 0
  into.dx = 0
  into.dy = 0
  into.rotation = 0
  into.squash = 1
  if (sinceCheer >= 0 && sinceCheer < MINTY_CHEER_MS) {
    into.pose = 'cheer'
    into.dy = -3 * Math.abs(Math.sin((Math.PI * sinceCheer) / 260))
    return
  }
  if (sinceMiss >= 0 && sinceMiss < MINTY_FLINCH_MS) {
    const left = 1 - sinceMiss / MINTY_FLINCH_MS
    into.pose = 'flinch'
    into.dx = Math.sin(sinceMiss * 0.09) * 1.5 * left
    into.squash = 1 - 0.12 * left
    return
  }
  if (cues.fever) {
    into.pose = ((cues.beat % 2) + 2) % 2 ? 'danceR' : 'danceL'
    into.dy = -jump - 2.5 * pulse
    into.rotation = 0.12 * sway
    return
  }
  if (jump > 0) {
    into.pose = 'jump'
    into.dy = -jump
    return
  }
  into.pose = 'idle'
  into.rotation = 0.07 * sway
  into.squash = 1 - 0.08 * pulse
}
