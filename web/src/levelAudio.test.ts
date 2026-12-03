import { describe, expect, it } from 'vitest'
import { type AudioDeps, loadLevelAudio, wantsOpus } from './levelAudio'

function memory(): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) }
}

/** A browser stand-in: `opus` says whether it claims and manages to decode Opus. */
function browser(claims: boolean, decodes: boolean) {
  const asked: string[] = []
  const store = memory()
  const deps: AudioDeps<string> = {
    store,
    canPlayType: () => (claims ? 'probably' : ''),
    fetchAudio: async (_hash, format) => {
      asked.push(format ?? 'original')
      return new TextEncoder().encode(format ?? 'original').buffer as ArrayBuffer
    },
    decode: async (bytes) => {
      const kind = new TextDecoder().decode(bytes)
      if (kind === 'opus' && !decodes) throw new Error('EncodingError')
      return kind
    },
  }
  return { deps, asked, store }
}

describe('loadLevelAudio', () => {
  it('uses the Opus copy where the browser can decode it', async () => {
    const { deps, asked } = browser(true, true)
    expect(await loadLevelAudio('0xabc', deps)).toEqual({ decoded: 'opus', format: 'opus', bytes: 4 })
    expect(asked).toEqual(['opus'])
  })

  it('downloads only the original where the browser says it cannot', async () => {
    const { deps, asked } = browser(false, false)
    expect((await loadLevelAudio('0xabc', deps)).format).toBe('original')
    expect(asked).toEqual(['original'])
  })

  it('falls back when decoding fails, and does not try Opus there again', async () => {
    const { deps, asked, store } = browser(true, false)
    expect((await loadLevelAudio('0xabc', deps)).decoded).toBe('original')
    expect(asked).toEqual(['opus', 'original'])
    expect(store.data.size).toBe(1)
    expect(wantsOpus(deps)).toBe(false)
    await loadLevelAudio('0xabc', deps)
    expect(asked).toEqual(['opus', 'original', 'original'])
  })

  it('falls back when the Opus download itself fails', async () => {
    const { deps } = browser(true, true)
    const fetchAudio = deps.fetchAudio
    deps.fetchAudio = async (hash, format) => {
      if (format) throw new Error('HTTP 502')
      return fetchAudio(hash)
    }
    expect((await loadLevelAudio('0xabc', deps)).format).toBe('original')
  })

  it('reports the failure when even the original cannot be had', async () => {
    const { deps } = browser(true, false)
    deps.fetchAudio = async () => {
      throw new Error('HTTP 404')
    }
    await expect(loadLevelAudio('0xabc', deps)).rejects.toThrow('HTTP 404')
  })

  it('copes with storage or the capability check throwing', () => {
    expect(wantsOpus({ canPlayType: () => 'maybe' })).toBe(true)
    expect(
      wantsOpus({
        canPlayType: () => {
          throw new Error('no media')
        },
      }),
    ).toBe(false)
  })
})
