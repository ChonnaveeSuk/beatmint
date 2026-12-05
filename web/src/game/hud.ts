/** Small pure helpers for the play screen's side panels. */

/** Song position as a share of its length, 0 to 1. */
export function songProgress(nowMs: number, durationMs: number): number {
  if (!(durationMs > 0)) return 0
  return Math.max(0, Math.min(1, nowMs / durationMs))
}

/** Accuracy in basis points as the percentage shown while playing: 9750 → "97.5%". */
export function formatAccuracy(accuracyBp: number, judged: number): string {
  return judged > 0 ? `${(accuracyBp / 100).toFixed(1)}%` : '--.-%'
}

/**
 * Counts misses from the start of a run until the first hit. Five in a row with nothing
 * hit means the player has not understood when to press, and gets a hint.
 */
export class OpeningMisses {
  static readonly HINT_AT = 5
  private misses = 0
  private settled = false

  /** Returns true exactly once: when the hint should appear. */
  miss(count = 1): boolean {
    if (this.settled) return false
    const before = this.misses
    this.misses += count
    if (before < OpeningMisses.HINT_AT && this.misses >= OpeningMisses.HINT_AT) {
      this.settled = true
      return true
    }
    return false
  }

  /** A note was hit: the player has it, no hint from here on. Returns true if a hint was showing. */
  hit(): boolean {
    const wasHinting = this.settled && this.misses >= OpeningMisses.HINT_AT
    this.settled = true
    this.misses = 0
    return wasHinting
  }
}

/** `0x1234…abcd`. */
export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}
