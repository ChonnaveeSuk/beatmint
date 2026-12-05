/**
 * Song time comes from the audio hardware's clock, never from timers or frame counts.
 *
 * Default: `AudioContext.currentTime`. It only moves once per audio block (about 3 ms, but
 * 10 ms or more with some drivers), so presses and note positions are quantised to that step.
 *
 * Precise mode (feature flag `preciseClock`): the same clock, read between blocks. The
 * browser reports which audio time was at the output at which `performance.now()`
 * (`getOutputTimestamp`); an event's own timestamp is placed on that line.
 */
export interface ClockSource {
  readonly currentTime: number
  readonly state?: string
  readonly outputLatency?: number
  readonly baseLatency?: number
  getOutputTimestamp?: () => { contextTime?: number; performanceTime?: number }
}

/** A precise reading of "now" further than this from `currentTime` is treated as a broken report. */
const MAX_DISAGREEMENT_S = 0.1
/** An event is never placed further back than this, however old its timestamp claims to be. */
const MAX_EVENT_AGE_MS = 500

/**
 * Audio-clock time in seconds for something that happened at `perfMs` (an event's
 * `timeStamp`, or `performance.now()`). Falls back to `currentTime` whenever the precise
 * reading is unavailable or implausible, so turning the flag on can never be worse than off.
 *
 * The report is checked at `nowPerfMs` (the present), not at the event's own time: an event
 * the browser delivered late (a busy frame on a phone) is still placed when the finger
 * landed, instead of being judged late by however long the delivery took.
 */
export function audioTimeAt(context: ClockSource, perfMs: number | undefined, precise: boolean, nowPerfMs: number = performance.now()): number {
  const coarse = context.currentTime
  if (!precise || perfMs === undefined || (context.state !== undefined && context.state !== 'running')) return coarse
  const stamp = context.getOutputTimestamp?.()
  if (!stamp || !stamp.performanceTime || stamp.contextTime === undefined) return coarse
  // The stamp is the time now leaving the speakers, which trails `currentTime` by the output
  // latency. Adding it back keeps offsets calibrated in either mode valid in the other.
  const latency = context.outputLatency || context.baseLatency || 0
  const preciseNow = stamp.contextTime + (nowPerfMs - stamp.performanceTime) / 1000 + latency
  if (!Number.isFinite(preciseNow) || Math.abs(preciseNow - coarse) > MAX_DISAGREEMENT_S) return coarse
  const ageMs = Math.max(0, Math.min(MAX_EVENT_AGE_MS, nowPerfMs - perfMs))
  return Number.isFinite(ageMs) ? preciseNow - ageMs / 1000 : coarse
}

export class SongClock {
  private startAt = 0
  private source?: AudioBufferSourceNode
  private readonly context: AudioContext
  private readonly precise: boolean

  constructor(context: AudioContext, precise = false) {
    this.context = context
    this.precise = precise
  }

  /**
   * Schedules playback `leadInMs` from now; song time is negative until the audio starts.
   * `tap` also receives the song (an analyser for the visualiser); it changes nothing audible.
   */
  start(buffer: AudioBuffer, leadInMs: number, tap?: AudioNode): void {
    this.source = this.context.createBufferSource()
    this.source.buffer = buffer
    this.source.connect(this.context.destination)
    if (tap) this.source.connect(tap)
    this.startAt = this.context.currentTime + leadInMs / 1000
    this.source.start(this.startAt)
  }

  /** Song time now, or at `perfMs` when given (used only in precise mode). */
  nowMs(perfMs?: number): number {
    return (audioTimeAt(this.context, perfMs, this.precise) - this.startAt) * 1000
  }

  stop(): void {
    try {
      this.source?.stop()
    } catch {
      // already stopped
    }
    this.source?.disconnect()
    this.source = undefined
  }
}
