/**
 * The game's own sound effects, worked out sample by sample. They stand in for the files of
 * `just make-sfx` (web/public/sfx/) until those exist, and for any file that cannot be
 * loaded. Each is rendered once into an AudioBuffer before a run starts, so a key press only
 * starts a buffer that is already there: nothing is built while the player waits.
 *
 * Pure functions of the sample rate: the same samples every time, on every device.
 */

export type SynthName = 'hit-perfect' | 'hit-great' | 'hit-good' | 'miss' | 'boss-hurt' | 'boss-rage' | 'boss-defeated' | 'combo' | 'tick' | 'go'

type Wave = 'square' | 'triangle' | 'sawtooth' | 'noise'

interface Note {
  wave: Wave
  /** Seconds from the start of the sound. */
  at: number
  seconds: number
  /** Start and end frequency in Hz; the pitch glides between them. Ignored for noise. */
  from: number
  to: number
  gain: number
}

/** Rises from silence in this long, so the first sample does not click. */
const ATTACK_SECONDS = 0.001

const NOTES: Record<SynthName, Note[]> = {
  // One short blip per grade: brighter and tighter the better the hit.
  'hit-perfect': [
    { wave: 'triangle', at: 0, seconds: 0.07, from: 1568, to: 2093, gain: 0.5 },
    { wave: 'square', at: 0.012, seconds: 0.05, from: 3136, to: 3136, gain: 0.08 },
  ],
  'hit-great': [{ wave: 'triangle', at: 0, seconds: 0.07, from: 1175, to: 1397, gain: 0.45 }],
  'hit-good': [{ wave: 'triangle', at: 0, seconds: 0.06, from: 880, to: 880, gain: 0.4 }],
  // A falling buzz, and the thud of the boss hitting back under it.
  miss: [
    { wave: 'sawtooth', at: 0, seconds: 0.12, from: 196, to: 110, gain: 0.22 },
    { wave: 'square', at: 0, seconds: 0.18, from: 140, to: 55, gain: 0.2 },
  ],
  'boss-hurt': [
    { wave: 'noise', at: 0, seconds: 0.07, from: 0, to: 0, gain: 0.2 },
    { wave: 'square', at: 0, seconds: 0.11, from: 320, to: 120, gain: 0.16 },
  ],
  // Three rising sirens: the rage phase is about to start.
  'boss-rage': [0, 0.38, 0.76].map((at) => ({ wave: 'sawtooth' as const, at, seconds: 0.3, from: 520, to: 1040, gain: 0.25 })),
  // A blast, a tumble down the scale, then a bright chord.
  'boss-defeated': [
    { wave: 'noise', at: 0, seconds: 0.35, from: 0, to: 0, gain: 0.25 },
    ...[988, 784, 587, 392].map((from, index) => ({ wave: 'square' as const, at: 0.05 + index * 0.08, seconds: 0.1, from, to: from * 0.8, gain: 0.16 })),
    ...[784, 988, 1319].map((from) => ({ wave: 'triangle' as const, at: 0.45, seconds: 0.55, from, to: from, gain: 0.14 })),
  ],
  // A quick rising arpeggio.
  combo: [784, 988, 1175].map((from, index) => ({ wave: 'square' as const, at: index * 0.07, seconds: 0.09, from, to: from, gain: 0.16 })),
  // The countdown: 3, 2, 1 tick low; go rings higher and longer.
  tick: [{ wave: 'square', at: 0, seconds: 0.08, from: 660, to: 660, gain: 0.16 }],
  go: [{ wave: 'square', at: 0, seconds: 0.22, from: 1319, to: 1319, gain: 0.16 }],
}

export const SYNTH_NAMES = Object.keys(NOTES) as SynthName[]

/** Length of a sound in seconds: its last note's end. */
export function synthSeconds(name: SynthName): number {
  return Math.max(...NOTES[name].map((note) => note.at + note.seconds))
}

function waveAt(wave: Wave, phase: number, noise: () => number): number {
  const cycle = phase - Math.floor(phase)
  switch (wave) {
    case 'square':
      return cycle < 0.5 ? 1 : -1
    case 'triangle':
      return cycle < 0.25 ? cycle * 4 : cycle < 0.75 ? 2 - cycle * 4 : cycle * 4 - 4
    case 'sawtooth':
      return 2 * cycle - 1
    case 'noise':
      return noise()
  }
}

/** Mono samples in -1..1 for `name` at `sampleRate`. */
export function synthesize(name: SynthName, sampleRate: number): Float32Array {
  const out = new Float32Array(Math.ceil(synthSeconds(name) * sampleRate))
  // Seeded, so the noise is the same every time.
  let seed = 7
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 2147483648 - 1)
  for (const note of NOTES[name]) {
    const start = Math.round(note.at * sampleRate)
    const length = Math.round(note.seconds * sampleRate)
    const glide = Math.log(note.to / note.from || 1)
    let phase = 0
    for (let i = 0; i < length && start + i < out.length; i++) {
      const t = i / sampleRate
      const progress = i / length
      // The pitch glides exponentially and the level falls exponentially to -80 dB, as the
      // WebAudio ramps of the first version of these sounds did.
      phase += (note.from * Math.exp(glide * progress)) / sampleRate
      const level = note.gain * Math.min(1, t / ATTACK_SECONDS) * 10 ** (-4 * progress)
      out[start + i] += waveAt(note.wave, phase, noise) * level
    }
  }
  return out
}
