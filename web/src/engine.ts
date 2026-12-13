import init, { beatmapHash, bossHp, engineVersion, generateBeatmap, generateBossBeatmap, hitDamage, LiveJudge, withAudio } from './engine-wasm/beatmint_engine'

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
  /** The boss's rage phase; only levels made in boss mode have one. */
  rage?: { startMs: number; endMs: number }
  /** keccak256 of the song file, part of the hash: the server stores no other file for the level. */
  audioHash?: string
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

/**
 * `audio`: the song file exactly as it will be uploaded; the beatmap names it (`audioHash`).
 * `pcm`: that song decoded to mono samples.
 * `boss`: chart the loudest stretch of the song as the boss's rage phase.
 * `askedBpm`: the tempo the song was asked for, when it was made from a prompt. A detected
 * tempo that is twice, half, 3/2 or 2/3 of it is put right and the notes follow that grid.
 */
export function buildLevel(audio: ArrayBuffer, pcm: Float32Array, sampleRate: number, difficulty: Difficulty, boss = false, askedBpm?: number): Level {
  const notes = (boss ? generateBossBeatmap : generateBeatmap)(pcm, sampleRate, DIFFICULTIES.indexOf(difficulty), askedBpm)
  const json = withAudio(notes, new Uint8Array(audio))
  return { beatmap: JSON.parse(json) as Beatmap, json, hash: beatmapHash(json) }
}

export { bossHp, engineVersion, hitDamage, LiveJudge }
