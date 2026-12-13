import { afterEach, describe, expect, it, vi } from 'vitest'
import { PUBLIC_CREATE_OFF_TEXT, SongRefused, fetchCommentary, generateSong, loadAiMode, parseEvents, songErrorText, statusText } from './songs'

describe('parseEvents', () => {
  it('returns complete events and keeps the unfinished tail', () => {
    const { events, rest } = parseEvents('event: status\ndata: {"stage":"planning"}\n\nevent: done\ndata: {"a"')
    expect(events).toEqual([{ event: 'status', data: '{"stage":"planning"}' }])
    expect(rest).toBe('event: done\ndata: {"a"')
  })

  it('handles CRLF, comments and multi-line data', () => {
    const { events, rest } = parseEvents(': keep-alive\r\n\r\nevent: note\r\ndata: one\r\ndata: two\r\n\r\n')
    expect(events).toEqual([{ event: 'note', data: 'one\ntwo' }])
    expect(rest).toBe('')
  })

  it('names an event without an event line "message"', () => {
    expect(parseEvents('data: hi\n\n').events).toEqual([{ event: 'message', data: 'hi' }])
  })
})

describe('statusText', () => {
  it('names the song once the server has', () => {
    expect(statusText({ stage: 'planning' })).toContain('คิดชื่อเพลง')
    expect(statusText({ stage: 'composing', title: 'Night Drive', bpm: 152 })).toBe('กำลังแต่งเพลง "Night Drive" · 152 BPM…')
    expect(statusText({ stage: 'composing' })).toBe('กำลังแต่งเพลง…')
  })
})

/** A fetch whose body arrives in the given pieces. */
function streaming(chunks: string[], status = 200) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
  return vi.fn(async () => new Response(body, { status }))
}

describe('generateSong', () => {
  afterEach(() => vi.unstubAllGlobals())
  const done = { plan: { id: 'a', title: 'T', difficulty: 'normal', musicPrompt: 'm', bpm: 120, mock: true }, audioUrl: '/api/songs/a/audio', cached: false }

  it('reports stages in order even when events are split across chunks', async () => {
    const text = `event: status\ndata: {"stage":"planning"}\n\nevent: status\ndata: {"stage":"composing","title":"T","bpm":120}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n`
    vi.stubGlobal('fetch', streaming([text.slice(0, 20), text.slice(20, 95), text.slice(95)]))
    const stages: string[] = []
    const song = await generateSong('x', (status) => stages.push(status.stage))
    expect(stages).toEqual(['planning', 'composing'])
    expect(song).toEqual(done)
  })

  it('passes on that the server is working without the language model', async () => {
    const plan = { ...done.plan, mock: false, fallback: true }
    const text = `event: status\ndata: {"stage":"composing","title":"T","bpm":120,"musicPrompt":"m","fallback":true}\n\nevent: done\ndata: ${JSON.stringify({ ...done, plan })}\n\n`
    vi.stubGlobal('fetch', streaming([text]))
    const seen: (boolean | undefined)[] = []
    const song = await generateSong('x', (status) => seen.push(status.fallback))
    expect(seen).toEqual([true])
    expect(song.plan.fallback).toBe(true)
  })

  it('fails with the server message when generation fails', async () => {
    vi.stubGlobal('fetch', streaming(['event: failed\ndata: {"message":"the song could not be made"}\n\n']))
    await expect(generateSong('x', () => {})).rejects.toThrow('the song could not be made')
  })

  it('fails when the stream ends early', async () => {
    vi.stubGlobal('fetch', streaming(['event: status\ndata: {"stage":"planning"}\n\n']))
    await expect(generateSong('x', () => {})).rejects.toThrow('stopped before')
  })

  it('fails with the error body on a refused request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'bad_prompt', message: 'the prompt must be 1 to 300 characters' }), { status: 400 })))
    await expect(generateSong('', () => {})).rejects.toThrow('1 to 300')
  })

  it('passes on why the server refused and how long to wait', async () => {
    const reply = { error: 'song_cooldown', message: 'you made a song a moment ago; try again in 171 seconds', retryAfterSeconds: 171 }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply), { status: 429, headers: { 'retry-after': '171' } })))
    const refused = await generateSong('another song', () => {}).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(SongRefused)
    expect(refused).toMatchObject({ code: 'song_cooldown', retryAfterSeconds: 171 })
    // A reply that is not the server's own (a proxy's page) still has the header to go by.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>slow down</html>', { status: 429, headers: { 'retry-after': '30' } })))
    expect(await generateSong('another song', () => {}).catch((error: unknown) => error)).toMatchObject({ code: null, retryAfterSeconds: 30 })
  })

  it('names the guest wallet only when the browser has one', async () => {
    const bodies: string[] = []
    const fetched = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body))
      return new Response('{}', { status: 400 })
    })
    vi.stubGlobal('fetch', fetched)
    await generateSong('a song', () => {}).catch(() => {})
    await generateSong('a song', () => {}, undefined, undefined, '0xabc').catch(() => {})
    expect(bodies.map((body) => JSON.parse(body))).toEqual([{ prompt: 'a song' }, { prompt: 'a song', player: '0xabc' }])
  })
})

describe('songErrorText', () => {
  it('says in Thai how many seconds to wait, and nothing of the raw reply', () => {
    const cooldown = songErrorText(new SongRefused('you made a song a moment ago; try again in 171 seconds', 'song_cooldown', 171))
    expect(cooldown).toContain('รออีก 171 วินาที')
    expect(cooldown).toContain('ราว 3 นาที')
    const full = songErrorText(new SongRefused("players have made all of this hour's songs", 'songs_full', 2999.2))
    expect(full).toContain('รออีก 3,000 วินาที')
    expect(full).toContain('ราว 50 นาที')
    expect(songErrorText(new SongRefused('soon', 'song_cooldown', 42))).toContain('รออีก 42 วินาที แล้ว')
    expect(songErrorText(new SongRefused('HTTP 429', 'song_cooldown', null))).toContain('รอสักครู่')
    expect(songErrorText(new SongRefused('levels are made at the host screen today', 'public_create_off', null))).toBe(PUBLIC_CREATE_OFF_TEXT)
    expect(songErrorText(new SongRefused('the prompt must be 3 to 300 characters', 'bad_prompt', null))).toContain('อย่างน้อย 3 ตัวอักษร')
    for (const text of [cooldown, full, songErrorText(new Error('Failed to fetch')), songErrorText(new SongRefused('HTTP 502', null, null))]) {
      expect(text).not.toMatch(/[A-Za-z]{4,}/)
    }
  })
})

describe('loadAiMode', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('asks again after a failed request and reports what the server says', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ai: 'live' })))
    vi.stubGlobal('fetch', fetchMock)
    expect(await loadAiMode(3, 0)).toBe('live')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('gives up after the last attempt, and at once when there is no server', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', failing)
    expect(await loadAiMode(2, 0)).toBeNull()
    expect(failing).toHaveBeenCalledTimes(2)
    const missing = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    vi.stubGlobal('fetch', missing)
    expect(await loadAiMode(3, 0)).toBeNull()
    expect(missing).toHaveBeenCalledTimes(1)
  })
})

describe('fetchCommentary', () => {
  afterEach(() => vi.unstubAllGlobals())
  const summary = { score: 1, accuracyBp: 5000, maxCombo: 3, perfect: 1, great: 0, good: 0, miss: 2, rank: 'C' } as unknown as Parameters<typeof fetchCommentary>[1]
  const reply = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }) as Response)

  it('says when the line is a built-in one, and treats a missing flag as not', async () => {
    vi.stubGlobal('fetch', reply({ text: 'เริ่มจับทางได้แล้ว', audioUrl: '/api/commentary/fair-2/audio', mock: false, fallback: true }))
    expect(await fetchCommentary('T', summary)).toEqual({ text: 'เริ่มจับทางได้แล้ว', audioUrl: '/api/commentary/fair-2/audio', fallback: true })
    vi.stubGlobal('fetch', reply({ text: 'x', audioUrl: null }))
    expect(await fetchCommentary('T', summary)).toEqual({ text: 'x', audioUrl: null, fallback: false })
  })

  it('is null when the server has no announcer', async () => {
    vi.stubGlobal('fetch', reply({ error: 'ai_off' }, false))
    expect(await fetchCommentary('T', summary)).toBeNull()
  })
})
