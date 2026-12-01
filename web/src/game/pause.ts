/** What the pause logic needs from the page and the audio context; faked in tests. */
export interface PauseHost {
  isHidden(): boolean
  suspendAudio(): void
  resumeAudio(): void
  onChange(paused: boolean): void
}

/**
 * Freezes the song when the player cannot see or control it. Song time is read from the
 * audio context, so suspending the context stops audio, notes and judgement together and
 * nothing is missed while the tab is in the background.
 */
export class PauseGuard {
  paused = false
  private readonly host: PauseHost

  constructor(host: PauseHost) {
    this.host = host
  }

  /** Call on `visibilitychange`. */
  visibilityChanged(): void {
    if (this.host.isHidden()) this.pause()
  }

  /** Call when the audio context stops running on its own (device change, OS interruption). */
  audioStopped(): void {
    if (!this.paused) {
      this.paused = true
      this.host.onChange(true)
    }
  }

  pause(): void {
    if (this.paused) return
    this.paused = true
    this.host.suspendAudio()
    this.host.onChange(true)
  }

  /** Returns true when it actually resumed, so the caller can swallow the key that did it. */
  resume(): boolean {
    if (!this.paused) return false
    this.paused = false
    this.host.resumeAudio()
    this.host.onChange(false)
    return true
  }
}
