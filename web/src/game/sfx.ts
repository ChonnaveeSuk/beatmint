/**
 * Sound effects. Every sound is an AudioBuffer made before the run starts: the file from
 * `just make-sfx` (web/public/sfx/) when there is one, decoded once per page, or else the
 * game's own (sfxSynth.ts). A press only starts a buffer that is already there, so the
 * sound adds nothing to the time between a key and what the player hears.
 *
 * They play on the same context as the song but are never read by the judge: muting them,
 * or a file that fails to load, changes nothing else.
 */

import { type SynthName, synthesize } from './sfxSynth'

export type SfxName = 'hit-perfect' | 'hit-great' | 'hit-good' | 'miss' | 'boss-hurt' | 'boss-rage' | 'boss-defeated' | 'combo'

export const SFX_NAMES: readonly SfxName[] = ['hit-perfect', 'hit-great', 'hit-good', 'miss', 'boss-hurt', 'boss-rage', 'boss-defeated', 'combo']

/** The sound of each grade, by its number: perfect, great, good, miss. */
export const GRADE_SFX: readonly SfxName[] = ['hit-perfect', 'hit-great', 'hit-good', 'miss']

/** How loud each sound is next to the others, before the master level. */
export const MIX: Record<SynthName, number> = {
  'hit-perfect': 0.5,
  'hit-great': 0.45,
  'hit-good': 0.4,
  miss: 0.5,
  'boss-hurt': 0.35,
  'boss-rage': 0.55,
  'boss-defeated': 0.7,
  combo: 0.5,
  tick: 0.6,
  go: 0.6,
}

/** All the effects together, kept well under the song: a file peaks at -3 dBFS before this. */
export const MASTER = 0.6

/** A sound played again within this many ms is skipped: a boss groaning on every note of a
 * fast run would bury the hits. */
const MIN_GAP_MS: Partial<Record<SynthName, number>> = { 'boss-hurt': 300 }

export interface SfxEntry {
  name: SfxName
  /** Plain file name in /sfx/. */
  file: string
  /** Brings the file to the common peak (written by `just make-sfx`). */
  gain: number
}

/** The usable entries of /sfx/manifest.json; anything else is ignored. */
export function parseSfxManifest(raw: unknown): SfxEntry[] {
  const sounds = (raw as { sounds?: unknown } | null)?.sounds
  if (!Array.isArray(sounds)) return []
  const seen = new Set<string>()
  const entries: SfxEntry[] = []
  for (const sound of sounds as Record<string, unknown>[]) {
    const { name, file, gain } = sound ?? {}
    if (typeof name !== 'string' || !SFX_NAMES.includes(name as SfxName) || seen.has(name)) continue
    // Only plain file names: nothing that could point outside the sfx folder.
    if (typeof file !== 'string' || !/^[\w.-]+$/.test(file)) continue
    seen.add(name)
    entries.push({ name: name as SfxName, file, gain: typeof gain === 'number' && Number.isFinite(gain) ? Math.max(0.1, Math.min(4, gain)) : 1 })
  }
  return entries
}

/**
 * Seconds into `samples` where the sound starts: the first sample louder than `threshold`
 * (or a tenth of the loudest, for a quiet file), less half a millisecond. An MP3 decoder
 * puts about 25 ms of its own silence first.
 */
export function soundStart(samples: Float32Array, sampleRate: number, threshold = 0.02): number {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  const level = Math.min(threshold, peak / 10)
  if (level <= 0) return 0
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > level) return Math.max(0, i / sampleRate - 0.0005)
  }
  return 0
}

/** Combos worth a fanfare: 50, 100, then every 100. */
export function comboMilestone(previous: number, current: number): number | null {
  if (current <= previous) return null
  for (const mark of [50, 100]) if (previous < mark && current >= mark) return current >= 100 ? 100 * Math.floor(current / 100) : mark
  if (current >= 200 && Math.floor(current / 100) > Math.floor(previous / 100)) return 100 * Math.floor(current / 100)
  return null
}

/** Every 10 in a row: the multiple of 10 the combo has just reached, or null. */
export function comboStep(previous: number, current: number, every = 10): number | null {
  if (current <= previous || current < every) return null
  return Math.floor(current / every) > Math.floor(previous / every) ? every * Math.floor(current / every) : null
}

/** The lead-in as a countdown: 3, 2, 1 in its last 2.4 seconds, then 0 (go). Null before that. */
export function countdownDigit(songMs: number): 3 | 2 | 1 | 0 | null {
  if (songMs >= 0) return 0
  if (songMs >= -800) return 1
  if (songMs >= -1600) return 2
  if (songMs >= -2400) return 3
  return null
}

interface Sound {
  buffer: AudioBuffer
  /** Where in the buffer the sound starts, in seconds. */
  offset: number
  /** The file's own gain (1 for the game's sounds). */
  gain: number
}

/** The game's own sounds are worked out once per sample rate and kept for every later run. */
const made = new Map<string, Float32Array>()

function synthesized(name: SynthName, sampleRate: number): Float32Array {
  const key = `${name}@${sampleRate}`
  let samples = made.get(key)
  if (!samples) made.set(key, (samples = synthesize(name, sampleRate)))
  return samples
}

/** The sound files, fetched and decoded once per page; every run after the first has them at once. */
let files: Promise<Map<SfxName, Sound>> | null = null

export function loadSfxFiles(context: BaseAudioContext): Promise<Map<SfxName, Sound>> {
  files ??= (async () => {
    const loaded = new Map<SfxName, Sound>()
    let entries: SfxEntry[] = []
    try {
      const response = await fetch('/sfx/manifest.json')
      if (response.ok) entries = parseSfxManifest(await response.json())
    } catch {
      // No files: the game's own sounds are used.
    }
    await Promise.all(
      entries.map(async (entry) => {
        try {
          const response = await fetch(`/sfx/${entry.file}`)
          if (!response.ok) return
          const buffer = await context.decodeAudioData(await response.arrayBuffer())
          loaded.set(entry.name, { buffer, offset: soundStart(buffer.getChannelData(0), buffer.sampleRate), gain: entry.gain })
        } catch {
          // This one stays the game's own sound.
        }
      }),
    )
    return loaded
  })()
  return files
}

export class Sfx {
  private readonly context: BaseAudioContext
  private readonly out: GainNode
  private readonly sounds = new Map<SynthName, Sound>()
  /** One gain per sound, made once: a press creates nothing but the buffer source itself. */
  private readonly levels = new Map<SynthName, GainNode>()
  private readonly lastPlayed = new Map<SynthName, number>()
  private enabled: boolean
  private disposed = false

  constructor(context: BaseAudioContext, enabled: boolean, useFiles = true) {
    this.context = context
    this.enabled = enabled
    this.out = context.createGain()
    this.out.gain.value = MASTER
    this.out.connect(context.destination)
    for (const name of Object.keys(MIX) as SynthName[]) {
      const samples = synthesized(name, context.sampleRate)
      const buffer = context.createBuffer(1, samples.length, context.sampleRate)
      buffer.getChannelData(0).set(samples)
      this.sounds.set(name, { buffer, offset: 0, gain: 1 })
      const level = context.createGain()
      level.gain.value = MIX[name]
      level.connect(this.out)
      this.levels.set(name, level)
    }
    if (useFiles) {
      void loadSfxFiles(context).then((loaded) => {
        if (this.disposed) return
        for (const [name, sound] of loaded) {
          this.sounds.set(name, sound)
          const level = this.levels.get(name)
          if (level) level.gain.value = MIX[name] * sound.gain
        }
      })
    }
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  /** Mutes or unmutes from the next sound on; a sound already playing finishes. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  /** Starts `name` now. Nothing is decoded or built here. */
  play(name: SynthName): void {
    if (!this.enabled || this.disposed) return
    const sound = this.sounds.get(name)
    const level = this.levels.get(name)
    if (!sound || !level) return
    const gap = MIN_GAP_MS[name]
    if (gap) {
      const now = this.context.currentTime * 1000
      if (now - (this.lastPlayed.get(name) ?? -1e9) < gap) return
      this.lastPlayed.set(name, now)
    }
    const source = this.context.createBufferSource()
    source.buffer = sound.buffer
    source.connect(level)
    source.start(0, sound.offset)
  }

  /** `grade` 0-2 for a hit, 3 for a miss. */
  grade(grade: number): void {
    const name = GRADE_SFX[grade]
    if (name) this.play(name)
  }

  /** 3, 2, 1 tick low; go (0) rings higher and longer. */
  countdown(digit: number): void {
    this.play(digit === 0 ? 'go' : 'tick')
  }

  dispose(): void {
    this.disposed = true
    this.out.disconnect()
  }
}
