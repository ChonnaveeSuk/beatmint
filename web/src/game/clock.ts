/**
 * Song time derived only from AudioContext.currentTime, the same clock the audio hardware
 * is scheduled on. Never from timers or frame counts.
 */
export class SongClock {
  private startAt = 0
  private source?: AudioBufferSourceNode
  private readonly context: AudioContext

  constructor(context: AudioContext) {
    this.context = context
  }

  /** Schedules playback `leadInMs` from now; song time is negative until the audio starts. */
  start(buffer: AudioBuffer, leadInMs: number): void {
    this.source = this.context.createBufferSource()
    this.source.buffer = buffer
    this.source.connect(this.context.destination)
    this.startAt = this.context.currentTime + leadInMs / 1000
    this.source.start(this.startAt)
  }

  nowMs(): number {
    return (this.context.currentTime - this.startAt) * 1000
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
