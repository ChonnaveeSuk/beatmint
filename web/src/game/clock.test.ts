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

// "Now" in these tests: 5 ms after the stamp, where the stamp line reads exactly currentTime.
const NOW = 5005

describe('audioTimeAt', () => {
  it('returns currentTime when the flag is off', () => {
    expect(audioTimeAt(context(), 5004, false, NOW)).toBe(10)
  })

  it('places an event between audio blocks when the flag is on', () => {
    // 4 ms after the stamp: 9.975 + 0.004 + 0.02 latency.
    expect(audioTimeAt(context(), 5004, true, NOW)).toBeCloseTo(9.999, 6)
    expect(audioTimeAt(context(), 5001, true, NOW)).toBeCloseTo(9.996, 6)
  })

  it('separates two presses that share one currentTime step', () => {
    const shared = context()
    const first = audioTimeAt(shared, 5001, true, NOW)
    const second = audioTimeAt(shared, 5004, true, NOW)
    expect((second - first) * 1000).toBeCloseTo(3, 6)
  })

  it('gives two presses with one timestamp the same time, even when handled apart', () => {
    // The second is handled 20 ms later, after currentTime has moved on a block.
    const first = audioTimeAt(context(), 5001, true, NOW)
    const second = audioTimeAt(context({ currentTime: 10.02 }), 5001, true, NOW + 20)
    expect(second).toBeCloseTo(first, 6)
  })

  it('places a press the browser delivered late at the moment of the touch', () => {
    // Touched 150 ms ago, handled only now: still 150 ms back, not "now".
    expect(audioTimeAt(context(), NOW - 150, true, NOW)).toBeCloseTo(9.85, 6)
    // Either side of what used to be a 100 ms cut-off is one continuous line.
    const before = audioTimeAt(context(), NOW - 99, true, NOW)
    const after = audioTimeAt(context(), NOW - 101, true, NOW)
    expect((before - after) * 1000).toBeCloseTo(2, 6)
  })

  it('never places a press in the future or absurdly far back', () => {
    expect(audioTimeAt(context(), NOW + 50, true, NOW)).toBeCloseTo(10, 6)
    expect(audioTimeAt(context(), NOW - 60_000, true, NOW)).toBeCloseTo(9.5, 6)
    expect(audioTimeAt(context(), Number.NaN, true, NOW)).toBe(10)
  })

  it('uses baseLatency when outputLatency is missing', () => {
    const source = context({ outputLatency: undefined, baseLatency: 0.01, currentTime: 9.99 })
    expect(audioTimeAt(source, 5000, true, NOW)).toBeCloseTo(9.985, 6)
  })

  it('falls back to currentTime when the precise reading cannot be trusted', () => {
    expect(audioTimeAt(context({ getOutputTimestamp: undefined }), 5004, true, NOW)).toBe(10)
    // Firefox reports zeros until the context is running.
    expect(audioTimeAt(context({ getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) }), 5004, true, NOW)).toBe(10)
    expect(audioTimeAt(context({ getOutputTimestamp: () => ({}) }), 5004, true, NOW)).toBe(10)
    // Paused: performance time keeps running but the song does not.
    expect(audioTimeAt(context({ state: 'suspended' }), 9000, true, 9000)).toBe(10)
    // A report that puts "now" more than 100 ms from currentTime is ignored.
    expect(audioTimeAt(context(), 5400, true, 5400)).toBe(10)
    expect(audioTimeAt(context(), undefined, true, NOW)).toBe(10)
  })
})
