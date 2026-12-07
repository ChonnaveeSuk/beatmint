/** Numbers behind the level preview: the song's outline and which notes are on show. */

/**
 * Loudest negative and positive sample in each of `buckets` equal slices of the song,
 * as [min0, max0, min1, max1, ...] in -1..1.
 */
export function waveformPeaks(samples: Float32Array, buckets: number): Float32Array {
  const peaks = new Float32Array(Math.max(0, buckets) * 2)
  if (samples.length === 0 || buckets <= 0) return peaks
  for (let bucket = 0; bucket < buckets; bucket++) {
    const from = Math.floor((bucket * samples.length) / buckets)
    const to = Math.max(from + 1, Math.floor(((bucket + 1) * samples.length) / buckets))
    let min = 0
    let max = 0
    for (let i = from; i < to && i < samples.length; i++) {
      const value = samples[i]
      if (value < min) min = value
      else if (value > max) max = value
    }
    peaks[bucket * 2] = Math.max(-1, min)
    peaks[bucket * 2 + 1] = Math.min(1, max)
  }
  return peaks
}

/** A real song takes about this long to compose (ElevenLabs Music, 45 s song: 6.4 s measured on 6 Dec 2026). */
export const USUAL_WAIT_SECONDS = 10
/** The brief is typed out within this time whatever its length, so it can be read while the song is made. */
export const TYPING_MS = 2000
export const TYPING_TICK_MS = 30

/** Characters to add on each tick so that `length` characters are typed within `TYPING_MS`; never fewer than 2. */
export function typingStep(length: number): number {
  return Math.max(2, Math.ceil(length / Math.floor(TYPING_MS / TYPING_TICK_MS)))
}

/** How many notes (sorted by time) start at or before `progress` (0..1) of the song. */
export function notesRevealed(notes: readonly { tMs: number }[], durationMs: number, progress: number): number {
  if (progress >= 1) return notes.length
  if (progress <= 0 || durationMs <= 0) return 0
  const limit = durationMs * progress
  let low = 0
  let high = notes.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (notes[middle].tMs <= limit) low = middle + 1
    else high = middle
  }
  return low
}

/** Where the four steps of making a level stand. */
export type ForgeStage = 'planning' | 'composing' | 'analysing' | 'ready'
export const FORGE_STEPS: { stage: ForgeStage; label: string }[] = [
  { stage: 'planning', label: 'ตีความ prompt' },
  { stage: 'composing', label: 'แต่งเพลง' },
  { stage: 'analysing', label: 'วิเคราะห์จังหวะ' },
  { stage: 'ready', label: 'mint' },
]

/** `done`, `active` or `todo` for each step, given the stage in progress. */
export function stepStates(current: ForgeStage): ('done' | 'active' | 'todo')[] {
  const at = FORGE_STEPS.findIndex((step) => step.stage === current)
  return FORGE_STEPS.map((_, index) => (index < at ? 'done' : index === at ? 'active' : 'todo'))
}
