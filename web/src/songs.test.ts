import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateSong, loadAiMode, parseEvents, statusText } from './songs'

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
