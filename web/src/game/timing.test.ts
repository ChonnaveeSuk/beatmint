import { describe, expect, it } from 'vitest'
import { ClockStepMeter, calibrate, delayStats, median, tapErrors, timingStats } from './timing'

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

describe('ClockStepMeter', () => {
  /** Runs `frames` frames at `fps` against an audio clock that only moves every `stepMs`. */
  function run(meter: ClockStepMeter, stepMs: number, frames: number, fps = 60, startMs = 0) {
    for (let frame = 0; frame < frames; frame++) {
      const realMs = startMs + frame * (1000 / fps)
      meter.sample(Math.floor(realMs / stepMs) * stepMs)
    }
  }

  it('has nothing to report before a full window', () => {
    const meter = new ClockStepMeter(60)
    run(meter, 10, 59)
    expect(meter.stats()).toEqual({ windows: 0, minMs: 0, medianMs: 0, maxMs: 0 })
  })

  it.each([
    ['128 frames at 48 kHz', 128000 / 48000],
    ['128 frames at 44.1 kHz', 128000 / 44100],
    ['10 ms driver', 10],
    ['1024 frames at 48 kHz', 1024000 / 48000],
  ])('recovers the step size: %s', (_name, stepMs) => {
    for (const fps of [60, 144]) {
      const meter = new ClockStepMeter(60)
      run(meter, stepMs, 600, fps)
      const stats = meter.stats()
      expect(stats.windows).toBe(10)
      expect(stats.minMs).toBeCloseTo(stepMs, 1)
      expect(stats.medianMs).toBeCloseTo(stepMs, 1)
      expect(stats.maxMs).toBeCloseTo(stepMs, 1)
    }
  })

  it('does not count a pause as a clock step', () => {
    const meter = new ClockStepMeter(60)
    run(meter, 10, 30)
    meter.interrupt()
    // The audio clock resumes 7.3 s later; that jump is not a step.
    run(meter, 10, 60, 60, 7300)
    const stats = meter.stats()
    expect(stats.windows).toBe(1)
    expect(stats.maxMs).toBeCloseTo(10, 1)
  })
})

describe('delayStats', () => {
  it('is empty for no samples', () => {
    expect(delayStats([])).toEqual({ count: 0, medianMs: 0, maxMs: 0 })
  })

  it('reports the median and the worst case without reordering the input', () => {
    const delays = [9, 1, 5]
    expect(delayStats(delays)).toEqual({ count: 3, medianMs: 5, maxMs: 9 })
    expect(delays).toEqual([9, 1, 5])
    expect(delayStats([4, 2, 8, 6])).toEqual({ count: 4, medianMs: 5, maxMs: 8 })
  })
})
