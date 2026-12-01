import { describe, expect, it } from 'vitest'
import { parseManifest } from './fallback'

describe('parseManifest', () => {
  it('reads well-formed entries', () => {
    const levels = parseManifest({ levels: [{ title: 'Neon Run', audio: 'neon-run.mp3' }] })
    expect(levels).toEqual([{ title: 'Neon Run', audio: 'neon-run.mp3' }])
  })

  it('returns nothing for a missing or malformed manifest instead of throwing', () => {
    expect(parseManifest(null)).toEqual([])
    expect(parseManifest({})).toEqual([])
    expect(parseManifest({ levels: 'nope' })).toEqual([])
  })

  it('drops entries with missing fields or paths outside the folder', () => {
    const levels = parseManifest({
      levels: [
        { title: 'ok', audio: 'a.mp3' },
        { title: 'no audio' },
        { audio: 'no-title.mp3' },
        { title: 'escape', audio: '../secret.mp3' },
        { title: 'remote', audio: 'https://example.com/a.mp3' },
        null,
      ],
    })
    expect(levels).toEqual([{ title: 'ok', audio: 'a.mp3' }])
  })
})
