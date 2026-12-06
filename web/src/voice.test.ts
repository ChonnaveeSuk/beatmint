import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VOICE_BUDGET_MS, type VoiceIo, newLeader, speak } from './voice'

/** A voice that takes `loadMs` to download; time is the fake timers' clock. */
function io(loadMs: number, log: string[], fail = false): VoiceIo<string> {
  return {
    now: () => Date.now(),
    load: (_url, signal) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => (fail ? reject(new Error('HTTP 404')) : resolve(new ArrayBuffer(8))), loadMs)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        })
      }),
    decode: async () => 'sound',
    play: (sound) => {
      log.push(`play ${sound}`)
      return () => log.push('silenced')
    },
  }
}

describe('speak', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('plays a line that arrives within the budget', async () => {
    const log: string[] = []
    const voice = speak('/line', VOICE_BUDGET_MS, io(1500, log))
    await vi.advanceTimersByTimeAsync(1600)
    expect(await voice.done).toBe('played')
    expect(log).toEqual(['play sound'])
  })

  it('gives up at four seconds and never plays a late line', async () => {
    const log: string[] = []
    const voice = speak('/line', VOICE_BUDGET_MS, io(6000, log))
    await vi.advanceTimersByTimeAsync(VOICE_BUDGET_MS + 10)
    expect(await voice.done).toBe('skipped')
    await vi.advanceTimersByTimeAsync(5000)
    expect(log).toEqual([])
  })

  it('does not start at all when the budget is already spent', async () => {
    const log: string[] = []
    expect(await speak('/line', 0, io(10, log)).done).toBe('skipped')
    expect(log).toEqual([])
  })

  it('can be stopped before it starts and while it plays', async () => {
    const log: string[] = []
    const early = speak('/line', VOICE_BUDGET_MS, io(1000, log))
    early.stop()
    await vi.advanceTimersByTimeAsync(1100)
    expect(await early.done).toBe('stopped')
    expect(log).toEqual([])
    const playing = speak('/line', VOICE_BUDGET_MS, io(100, log))
    await vi.advanceTimersByTimeAsync(200)
    expect(await playing.done).toBe('played')
    playing.stop()
    expect(log).toEqual(['play sound', 'silenced'])
  })

  it('reports a missing voice as failed, without throwing', async () => {
    const voice = speak('/line', VOICE_BUDGET_MS, io(50, [], true))
    await vi.advanceTimersByTimeAsync(100)
    expect(await voice.done).toBe('failed')
  })
})

describe('newLeader', () => {
  it('is nobody on the first look at the board, whoever leads', () => {
    expect(newLeader(undefined, '0xAAA')).toBeNull()
    expect(newLeader(undefined, null)).toBeNull()
  })

  it('is the player who took first place', () => {
    expect(newLeader(null, '0xAAA')).toBe('0xAAA')
    expect(newLeader('0xAAA', '0xBBB')).toBe('0xBBB')
  })

  it('is nobody when the leader only improved, or the board was cleared', () => {
    expect(newLeader('0xAAA', '0xaaa')).toBeNull()
    expect(newLeader('0xAAA', null)).toBeNull()
  })
})
