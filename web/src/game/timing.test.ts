import { describe, expect, it } from 'vitest'
import { calibrate, median, tapErrors, timingStats } from './timing'

describe('timingStats', () => {
  it('reports mean, spread and early/late counts', () => {
    const stats = timingStats([-20, -10, 0, 10, 40])
    expect(stats.count).toBe(5)
    expect(stats.meanMs).toBe(4)
    expect(stats.spreadMs).toBeCloseTo(20.59, 2)
    expect([stats.early, stats.late]).toEqual([2, 2])
  })

  it('is all zeros for no hits', () => {
    expect(timingStats([])).toEqual({ count: 0, meanMs: 0, spreadMs: 0, early: 0, late: 0 })
  })
})

describe('median', () => {
  it('handles odd and even lengths', () => {
    expect(median([5, 1, 9])).toBe(5)
    expect(median([4, 1, 9, 6])).toBe(5)
    expect(median([])).toBe(0)
  })
})

describe('tapErrors', () => {
  const first = 2000
  const period = 600

  it('measures each tap against its nearest beat', () => {
    const taps = [2040, 2635, 3250, 3795]
    expect(tapErrors(taps, first, period, 16)).toEqual([40, 35, 50, -5])
  })

  it('ignores taps outside the measured beats and taps between beats', () => {
    const taps = [1400, 2300, 2640, 2000 + 16 * 600]
    expect(tapErrors(taps, first, period, 16)).toEqual([40])
  })

  it('keeps only the closest tap when a beat is tapped twice', () => {
    expect(tapErrors([2100, 2030, 2600], first, period, 16)).toEqual([30, 0])
  })
})

describe('calibrate', () => {
  it('uses the median so one stray tap does not move the offset', () => {
    const result = calibrate([38, 42, 40, 41, 39, 43, 37, 200])
    expect(result?.offsetMs).toBe(41)
    expect(result?.taps).toBe(8)
  })

  it('recovers a known latency from simulated taps', () => {
    const latency = 65
    const jitter = [-8, 5, 0, 12, -3, 7, -10, 2, 4, -6, 9, -1]
    const taps = jitter.map((j, i) => 2000 + i * 600 + latency + j)
    const result = calibrate(tapErrors(taps, 2000, 600, 16))
    expect(result?.offsetMs).toBeGreaterThanOrEqual(62)
    expect(result?.offsetMs).toBeLessThanOrEqual(69)
  })

  it('refuses to calibrate from too few taps', () => {
    expect(calibrate([10, 12, 9])).toBeNull()
  })
})
