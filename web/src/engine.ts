import init, { beatmapHash, engineVersion, generateBeatmap, LiveJudge } from './engine-wasm/beatmint_engine'

export type Difficulty = 'easy' | 'normal' | 'hard'
export const DIFFICULTIES: Difficulty[] = ['easy', 'normal', 'hard']

export interface Note {
  tMs: number
  lane: number
}

export interface Beatmap {
  format: number
  difficulty: Difficulty
  bpmX100: number
  offsetMs: number
  durationMs: number
  notes: Note[]
}

export interface Summary {
  score: number
  maxCombo: number
  accuracyBp: number
  perfect: number
  great: number
  good: number
  miss: number
  /** Presses that hit nothing. */
  stray: number
  rank: string
}

export interface Level {
  beatmap: Beatmap
  /** Exact JSON the engine produced; the judge and the hash are built from this. */
  json: string
  hash: string
}

let ready: Promise<unknown> | undefined

export function loadEngine(): Promise<unknown> {
  ready ??= init()
  return ready
}

export function buildLevel(pcm: Float32Array, sampleRate: number, difficulty: Difficulty): Level {
  const json = generateBeatmap(pcm, sampleRate, DIFFICULTIES.indexOf(difficulty))
  return { beatmap: JSON.parse(json) as Beatmap, json, hash: beatmapHash(json) }
}

export { engineVersion, LiveJudge }
