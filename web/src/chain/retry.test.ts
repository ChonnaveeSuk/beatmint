import { describe, expect, it } from 'vitest'
import { askUntil } from './retry'

/** A clock that only moves when the code under test sleeps. */
function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => void (t += ms), at: () => t }
}

describe('askUntil', () => {
  it('returns the first answer without waiting', async () => {
    const time = clock()
    expect(await askUntil(async () => 'receipt', 60_000, 3_000, time.sleep, time.now)).toBe('receipt')
    expect(time.at()).toBe(0)
  })

  it('treats "receipt not found" and rate limits as not yet, and keeps asking quietly', async () => {
    const time = clock()
    let asked = 0
    const answer = await askUntil(
      async () => {
        asked += 1
        if (asked === 1) throw new Error('The Transaction Receipt with hash "0x14a4" could not be found')
        if (asked === 2) throw new Error('HTTP request failed. Status: 429')
        if (asked === 3) return null
        return { status: 'success' }
      },
      60_000,
      3_000,
      time.sleep,
      time.now,
    )
    expect(answer).toEqual({ status: 'success' })
    expect(asked).toBe(4)
    expect(time.at()).toBe(9_000)
  })

  it('gives up with null once the time is up, never past it', async () => {
    const time = clock()
    let asked = 0
    expect(await askUntil(async () => ((asked += 1), null), 60_000, 3_000, time.sleep, time.now)).toBeNull()
    expect(time.at()).toBe(60_000)
    expect(asked).toBe(21)
  })

  it('asks exactly once when given no time', async () => {
    const time = clock()
    let asked = 0
    expect(await askUntil(async () => ((asked += 1), false), 0, 3_000, time.sleep, time.now)).toBeNull()
    expect(asked).toBe(1)
  })
})
