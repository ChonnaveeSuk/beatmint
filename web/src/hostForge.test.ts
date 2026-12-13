import { describe, expect, it } from 'vitest'
import type { Level } from './engine'
import { type ForgeDeps, ForgeError, type ForgeStatus, forgeLevel, forgeText } from './hostForge'
import type { GeneratedSong } from './songs'

const level = { hash: '0xabc', json: '{}', beatmap: { notes: [] } } as unknown as Level
const song: GeneratedSong = { plan: { id: 's1', title: 'Night Drive', difficulty: 'hard', musicPrompt: 'synthwave', bpm: 150, mock: true }, audioUrl: '/api/songs/s1/audio', cached: false }
const bytes = { bytes: new ArrayBuffer(4), type: 'audio/mpeg' }

function deps(over: Partial<ForgeDeps> = {}) {
  const calls: unknown[][] = []
  const all: ForgeDeps = {
    generate: async (prompt, onStatus) => {
      calls.push(['generate', prompt])
      onStatus({ stage: 'planning' })
      onStatus({ stage: 'composing', title: 'Night Drive', bpm: 150 })
      return song
    },
    fetchSong: async (url) => (calls.push(['fetchSong', url]), bytes),
    analyse: async (_song, difficulty, askedBpm) => (calls.push(['analyse', difficulty, askedBpm]), level),
    upload: async (hash, title, _beatmap, _audio, prompt) => (calls.push(['upload', hash, title, prompt]), 'http://x/metadata.json'),
    mint: async (tokenUri, hash) => (calls.push(['mint', tokenUri, hash]), 7),
    ...over,
  }
  return { all, calls }
}

describe('forgeLevel', () => {
  it('goes from a prompt to a minted level, reporting every step', async () => {
    const { all, calls } = deps()
    const seen: ForgeStatus[] = []
    const made = await forgeLevel({ kind: 'prompt', prompt: '  synthwave night drive ' }, all, (status) => seen.push(status))
    expect(made).toEqual({ levelId: 7, title: 'Night Drive' })
    expect(seen.map((status) => status.stage)).toEqual(['planning', 'planning', 'composing', 'analysing', 'uploading', 'minting'])
    expect(seen.at(-1)).toEqual({ stage: 'minting', title: 'Night Drive', bpm: 150 })
    expect(calls).toEqual([
      ['generate', 'synthwave night drive'],
      ['fetchSong', '/api/songs/s1/audio'],
      // The tempo the song was asked for goes to the engine, to settle half and double time.
      ['analyse', 'hard', 150],
      ['upload', '0xabc', 'Night Drive', 'synthwave night drive'],
      ['mint', 'http://x/metadata.json', '0xabc'],
    ])
  })

  it('makes a level from a backup song without the song service', async () => {
    const { all, calls } = deps({ generate: async () => Promise.reject(new Error('must not be called')) })
    const seen: ForgeStatus[] = []
    const made = await forgeLevel({ kind: 'backup', title: 'Demo Loop', askedBpm: 84, load: async () => bytes }, all, (status) => seen.push(status))
    expect(made.levelId).toBe(7)
    expect(seen.map((status) => status.stage)).toEqual(['analysing', 'analysing', 'uploading', 'minting'])
    expect(calls).toEqual([
      ['analyse', 'normal', 84],
      ['upload', '0xabc', 'Demo Loop', undefined],
      ['mint', 'http://x/metadata.json', '0xabc'],
    ])
  })

  it('says which step failed, and whether a backup would still work', async () => {
    const down = await forgeLevel({ kind: 'prompt', prompt: 'x' }, deps({ generate: async () => Promise.reject(new Error('HTTP 502')) }).all, () => {}).catch((error: unknown) => error)
    expect(down).toBeInstanceOf(ForgeError)
    expect(down).toMatchObject({ stage: 'planning', songServiceDown: true, message: 'HTTP 502' })

    const lost = await forgeLevel({ kind: 'prompt', prompt: 'x' }, deps({ fetchSong: async () => Promise.reject(new Error('HTTP 404')) }).all, () => {}).catch((error: unknown) => error)
    expect(lost).toMatchObject({ stage: 'composing', songServiceDown: true })

    const chain = await forgeLevel({ kind: 'prompt', prompt: 'x' }, deps({ mint: async () => Promise.reject(new Error('out of gas')) }).all, () => {}).catch((error: unknown) => error)
    expect(chain).toMatchObject({ stage: 'minting', songServiceDown: false })

    const refused = await forgeLevel({ kind: 'prompt', prompt: 'x' }, deps({ mint: async () => null }).all, () => {}).catch((error: unknown) => error)
    expect(refused).toMatchObject({ stage: 'minting' })
  })

  it('refuses an empty prompt before asking anyone', async () => {
    const { all, calls } = deps()
    await expect(forgeLevel({ kind: 'prompt', prompt: '   ' }, all, () => {})).rejects.toBeInstanceOf(ForgeError)
    expect(calls).toEqual([])
  })
})

describe('forgeText', () => {
  it('names the song once it has a name', () => {
    expect(forgeText({ stage: 'planning' })).toContain('บอส')
    expect(forgeText({ stage: 'composing', title: 'Night Drive' })).toContain('"Night Drive"')
    expect(forgeText({ stage: 'minting', title: 'Night Drive' })).toContain('mint')
  })
})
