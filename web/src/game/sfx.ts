/**
 * Sound effects, synthesised with WebAudio: no audio files. They are scheduled on the same
 * context as the song but never read by the judge, so muting them changes nothing else.
 */

export interface Tone {
  wave: OscillatorType
  /** Start and end frequency in Hz; the pitch glides between them. */
  from: number
  to: number
  seconds: number
  gain: number
}

/** One short blip per grade: brighter and tighter the better the hit. Index 3 is a miss. */
export const GRADE_TONES: readonly Tone[] = [
  { wave: 'triangle', from: 1568, to: 2093, seconds: 0.07, gain: 0.16 },
  { wave: 'triangle', from: 1175, to: 1397, seconds: 0.07, gain: 0.14 },
  { wave: 'triangle', from: 880, to: 880, seconds: 0.06, gain: 0.12 },
  { wave: 'sawtooth', from: 196, to: 110, seconds: 0.12, gain: 0.1 },
]

/** Combos worth a fanfare: 50, 100, then every 100. */
export function comboMilestone(previous: number, current: number): number | null {
  if (current <= previous) return null
  for (const mark of [50, 100]) if (previous < mark && current >= mark) return current >= 100 ? 100 * Math.floor(current / 100) : mark
  if (current >= 200 && Math.floor(current / 100) > Math.floor(previous / 100)) return 100 * Math.floor(current / 100)
  return null
}

/** The lead-in as a countdown: 3, 2, 1 in its last 2.4 seconds, then 0 (go). Null before that. */
export function countdownDigit(songMs: number): 3 | 2 | 1 | 0 | null {
  if (songMs >= 0) return 0
  if (songMs >= -800) return 1
  if (songMs >= -1600) return 2
  if (songMs >= -2400) return 3
  return null
}

export class Sfx {
  private readonly out: GainNode | null
  private readonly context: AudioContext

  constructor(context: AudioContext, enabled: boolean) {
    this.context = context
    this.out = enabled ? context.createGain() : null
    this.out?.connect(context.destination)
  }

  private play(tone: Tone, delay = 0): void {
    if (!this.out) return
    const at = this.context.currentTime + delay
    const oscillator = this.context.createOscillator()
    const gain = this.context.createGain()
    oscillator.type = tone.wave
    oscillator.frequency.setValueAtTime(tone.from, at)
    oscillator.frequency.exponentialRampToValueAtTime(tone.to, at + tone.seconds)
    gain.gain.setValueAtTime(tone.gain, at)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + tone.seconds)
    oscillator.connect(gain).connect(this.out)
    oscillator.start(at)
    oscillator.stop(at + tone.seconds + 0.02)
  }

  /** `grade` 0-2 for a hit, 3 for a miss. */
  grade(grade: number): void {
    const tone = GRADE_TONES[grade]
    if (tone) this.play(tone)
  }

  /** A rising arpeggio; one more note for 100 and beyond. */
  combo(milestone: number): void {
    const notes = milestone >= 100 ? [784, 988, 1175, 1568] : [784, 988, 1175]
    notes.forEach((from, index) => this.play({ wave: 'square', from, to: from, seconds: 0.09, gain: 0.09 }, index * 0.07))
  }

  /** 3, 2, 1 tick low; go (0) rings higher and longer. */
  countdown(digit: number): void {
    this.play(digit === 0 ? { wave: 'square', from: 1319, to: 1319, seconds: 0.22, gain: 0.1 } : { wave: 'square', from: 660, to: 660, seconds: 0.08, gain: 0.1 })
  }

  /** The boss hits back after a miss: a low thud under the miss blip. */
  bossAttack(): void {
    this.play({ wave: 'square', from: 140, to: 55, seconds: 0.18, gain: 0.14 })
  }

  /** Two rising sirens: the rage phase is about to start. */
  rageWarning(): void {
    for (const delay of [0, 0.38, 0.76]) this.play({ wave: 'sawtooth', from: 520, to: 1040, seconds: 0.3, gain: 0.09 }, delay)
  }

  /** The boss falls: a tumble down the scale, then a bright chord. */
  bossDown(): void {
    ;[988, 784, 587, 392].forEach((from, index) => this.play({ wave: 'square', from, to: from * 0.8, seconds: 0.1, gain: 0.1 }, index * 0.08))
    ;[784, 988, 1319].forEach((from) => this.play({ wave: 'triangle', from, to: from, seconds: 0.5, gain: 0.08 }, 0.4))
  }

  dispose(): void {
    this.out?.disconnect()
  }
}
