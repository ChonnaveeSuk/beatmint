/**
 * Making a level from the host screen: a prompt (or a backup song when the song service is
 * down) becomes a song, a beatmap with a boss, a stored level and a minted NFT, in one go.
 * The steps themselves are passed in, so the order and the failure handling can be tested
 * without a browser, a server or a chain.
 */
import type { Beatmap, Difficulty, Level } from './engine'
import type { GeneratedSong, SongStatus } from './songs'

export type ForgeStage = 'planning' | 'composing' | 'analysing' | 'uploading' | 'minting'
export const FORGE_STAGES: ForgeStage[] = ['planning', 'composing', 'analysing', 'uploading', 'minting']

export interface ForgeStatus {
  stage: ForgeStage
  title?: string
  bpm?: number
}

export interface SongBytes {
  bytes: ArrayBuffer
  type: string
}

/** Where the song comes from: the song service, or a song that needs no service at all. */
export type ForgeSource = { kind: 'prompt'; prompt: string } | { kind: 'backup'; title: string; askedBpm?: number; load: () => Promise<SongBytes> }

export interface ForgeDeps {
  generate(prompt: string, onStatus: (status: SongStatus) => void): Promise<GeneratedSong>
  fetchSong(url: string): Promise<SongBytes>
  /** Decodes the song and charts it, with a rage phase for the boss. `askedBpm` is the tempo the song was asked for. */
  analyse(song: SongBytes, difficulty: Difficulty, askedBpm?: number): Promise<Level>
  /** Stores the level on the server; returns the token URI. */
  upload(hash: string, title: string, beatmap: Beatmap, audio: SongBytes, prompt?: string): Promise<string>
  /** Mints the level; null when the wallet's owner turned the transaction down. */
  mint(tokenUri: string, hash: string): Promise<number | null>
}

/** A failure, with the step it happened in. */
export class ForgeError extends Error {
  readonly stage: ForgeStage
  constructor(stage: ForgeStage, reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason))
    this.name = 'ForgeError'
    this.stage = stage
  }
  /** True when the song service is what failed: a backup song or an existing level still works. */
  get songServiceDown(): boolean {
    return this.stage === 'planning' || this.stage === 'composing'
  }
}

/** Runs every step in order and reports each one as it starts. Throws a `ForgeError`. */
export async function forgeLevel(source: ForgeSource, deps: ForgeDeps, onStatus: (status: ForgeStatus) => void): Promise<{ levelId: number; title: string }> {
  let stage: ForgeStage = source.kind === 'prompt' ? 'planning' : 'analysing'
  let title = source.kind === 'backup' ? source.title : undefined
  let bpm: number | undefined
  const enter = (next: ForgeStage) => {
    stage = next
    onStatus({ stage, title, bpm })
  }
  try {
    let song: SongBytes
    let difficulty: Difficulty = 'normal'
    let prompt: string | undefined
    if (source.kind === 'prompt') {
      prompt = source.prompt.trim()
      if (!prompt) throw new Error('พิมพ์แนวเพลงก่อน')
      enter('planning')
      const made = await deps.generate(prompt, (status) => {
        title = status.title ?? title
        bpm = status.bpm ?? bpm
        enter(status.stage)
      })
      title = made.plan.title
      bpm = made.plan.bpm
      difficulty = made.plan.difficulty
      // Still part of getting the song: a failed download is the song service's failure.
      song = await deps.fetchSong(made.audioUrl)
    } else {
      enter('analysing')
      song = await source.load()
    }
    enter('analysing')
    const level = await deps.analyse(song, difficulty, source.kind === 'prompt' ? bpm : source.askedBpm)
    enter('uploading')
    const tokenUri = await deps.upload(level.hash, title ?? 'BeatMint level', level.beatmap, song, prompt)
    enter('minting')
    const levelId = await deps.mint(tokenUri, level.hash)
    if (levelId === null) throw new Error('ยังไม่ได้ mint: transaction ไม่ถูกส่ง')
    return { levelId, title: title ?? '' }
  } catch (reason) {
    throw reason instanceof ForgeError ? reason : new ForgeError(stage, reason)
  }
}

/** The big line on the host screen while a level is being made. */
export function forgeText(status: ForgeStatus): string {
  const named = status.title ? ` "${status.title}"` : ''
  switch (status.stage) {
    case 'planning':
      return 'AI กำลังคิดเพลงและบอส…'
    case 'composing':
      return `กำลังแต่งเพลง${named} และปลุกบอส…`
    case 'analysing':
      return `กำลังวางโน้ต${named}…`
    case 'uploading':
      return `กำลังเก็บด่าน${named}…`
    case 'minting':
      return `กำลัง mint${named} เป็น NFT…`
  }
}
