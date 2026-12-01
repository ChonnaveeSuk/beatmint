export interface TimingStats {
  count: number
  /** Mean signed error: negative = early, positive = late. */
  meanMs: number
  /** Standard deviation of the error. */
  spreadMs: number
  early: number
  late: number
}

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function timingStats(errorsMs: number[]): TimingStats {
  const count = errorsMs.length
  if (count === 0) return { count: 0, meanMs: 0, spreadMs: 0, early: 0, late: 0 }
  const meanMs = errorsMs.reduce((sum, e) => sum + e, 0) / count
  const variance = errorsMs.reduce((sum, e) => sum + (e - meanMs) ** 2, 0) / count
  return {
    count,
    meanMs,
    spreadMs: Math.sqrt(variance),
    early: errorsMs.filter((e) => e < 0).length,
    late: errorsMs.filter((e) => e > 0).length,
  }
}

/**
 * Matches taps to metronome beats and returns each matched tap's error (tap − beat).
 * A tap further than 40% of a beat from every beat is ignored; each beat keeps its closest tap.
 */
export function tapErrors(tapsMs: number[], firstBeatMs: number, periodMs: number, beatCount: number): number[] {
  const best = new Map<number, number>()
  for (const tap of tapsMs) {
    const beat = Math.round((tap - firstBeatMs) / periodMs)
    if (beat < 0 || beat >= beatCount) continue
    const error = tap - (firstBeatMs + beat * periodMs)
    if (Math.abs(error) > periodMs * 0.4) continue
    const kept = best.get(beat)
    if (kept === undefined || Math.abs(error) < Math.abs(kept)) best.set(beat, error)
  }
  return [...best.entries()].sort((a, b) => a[0] - b[0]).map(([, error]) => error)
}

export const MIN_CALIBRATION_TAPS = 8

export interface Calibration {
  offsetMs: number
  spreadMs: number
  taps: number
}

/** Offset = median tap error (robust to a few stray taps). Null when there are too few taps to trust. */
export function calibrate(errorsMs: number[]): Calibration | null {
  if (errorsMs.length < MIN_CALIBRATION_TAPS) return null
  return { offsetMs: Math.round(median(errorsMs)), spreadMs: timingStats(errorsMs).spreadMs, taps: errorsMs.length }
}

/** "+12 ms" / "-3.5 ms": signed so early and late are never confused. */
export function formatMs(ms: number): string {
  const rounded = Math.round(ms * 10) / 10
  return `${rounded > 0 ? '+' : ''}${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ms`
}

export interface ClockStepStats {
  /** Completed measurement windows; zero means there is nothing to show yet. */
  windows: number
  minMs: number
  medianMs: number
  maxMs: number
}

/** Greatest common divisor of two durations, tolerant of floating-point noise. */
function commonStep(a: number, b: number): number {
  while (b > 0.05) [a, b] = [b, a % b]
  return a
}

/**
 * Measures how coarse the audio clock is. `currentTime` only ever moves by whole steps, so
 * every change seen between two frames is a multiple of the step, and the step is the
 * common divisor of those changes. Each window of frames gives one estimate; min / median /
 * max are over windows. Needs only the audio clock itself, no timers.
 */
export interface DelayStats {
  count: number
  medianMs: number
  maxMs: number
}

/** Median and worst case of a list of delays, for the debug panel. */
export function delayStats(delays: readonly number[]): DelayStats {
  if (delays.length === 0) return { count: 0, medianMs: 0, maxMs: 0 }
  const sorted = [...delays].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  const medianMs = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  return { count: sorted.length, medianMs, maxMs: sorted[sorted.length - 1] }
}

export class ClockStepMeter {
  private last: number | undefined
  private frames = 0
  private step = 0
  private readonly heights: number[] = []
  private readonly size: number

  constructor(framesPerWindow = 60) {
    this.size = framesPerWindow
  }

  /** Call once per frame with `currentTime` in milliseconds. */
  sample(audioMs: number): void {
    if (this.last !== undefined && audioMs > this.last) {
      const change = audioMs - this.last
      this.step = this.step === 0 ? change : commonStep(Math.max(this.step, change), Math.min(this.step, change))
    }
    this.last = audioMs
    if (++this.frames < this.size) return
    if (this.step > 0) this.heights.push(this.step)
    this.frames = 0
    this.step = 0
  }

  /** Drops the unfinished window; call when playback pauses, so the gap is not measured. */
  interrupt(): void {
    this.last = undefined
    this.frames = 0
    this.step = 0
  }

  stats(): ClockStepStats {
    if (this.heights.length === 0) return { windows: 0, minMs: 0, medianMs: 0, maxMs: 0 }
    return {
      windows: this.heights.length,
      minMs: Math.min(...this.heights),
      medianMs: median(this.heights),
      maxMs: Math.max(...this.heights),
    }
  }
}
