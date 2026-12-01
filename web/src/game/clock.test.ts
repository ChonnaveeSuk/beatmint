import { describe, expect, it } from 'vitest'
import { type ClockSource, audioTimeAt } from './clock'

function context(over: Partial<ClockSource> = {}): ClockSource {
  return {
    currentTime: 10,
    state: 'running',
    outputLatency: 0.02,
    // 9.975 s was at the speakers at performance time 5000 ms.
    getOutputTimestamp: () => ({ contextTime: 9.975, performanceTime: 5000 }),
    ...over,
  }
}

describe('audioTimeAt', () => {
  it('returns currentTime when the flag is off', () => {
    expect(audioTimeAt(context(), 5004, false)).toBe(10)
  })

  it('places an event between audio blocks when the flag is on', () => {
    // 4 ms after the stamp: 9.975 + 0.004 + 0.02 latency.
    expect(audioTimeAt(context(), 5004, true)).toBeCloseTo(9.999, 6)
    expect(audioTimeAt(context(), 5007, true)).toBeCloseTo(10.002, 6)
  })

  it('separates two presses that share one currentTime step', () => {
    const shared = context()
    const first = audioTimeAt(shared, 5001, true)
    const second = audioTimeAt(shared, 5006, true)
    expect((second - first) * 1000).toBeCloseTo(5, 6)
  })

  it('uses baseLatency when outputLatency is missing', () => {
    const source = context({ outputLatency: undefined, baseLatency: 0.01 })
    expect(audioTimeAt(source, 5000, true)).toBeCloseTo(9.985, 6)
  })

  it('falls back to currentTime when the precise reading cannot be trusted', () => {
    expect(audioTimeAt(context({ getOutputTimestamp: undefined }), 5004, true)).toBe(10)
    // Firefox reports zeros until the context is running.
    expect(audioTimeAt(context({ getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) }), 5004, true)).toBe(10)
    expect(audioTimeAt(context({ getOutputTimestamp: () => ({}) }), 5004, true)).toBe(10)
    // Paused: performance time keeps running but the song does not.
    expect(audioTimeAt(context({ state: 'suspended' }), 9000, true)).toBe(10)
    // A stamp that disagrees with currentTime by more than 100 ms is ignored.
    expect(audioTimeAt(context(), 5400, true)).toBe(10)
    expect(audioTimeAt(context(), undefined, true)).toBe(10)
  })
})
