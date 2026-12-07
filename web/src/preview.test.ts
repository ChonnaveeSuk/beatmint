import { describe, expect, it } from 'vitest'
import { TYPING_MS, TYPING_TICK_MS, notesRevealed, stepStates, typingStep, waveformPeaks } from './preview'

describe('waveformPeaks', () => {
  it('keeps the extremes of each slice', () => {
    const samples = new Float32Array([0.1, -0.5, 0.9, 0.2, -0.3, 0.4, 0, 0])
    expect(Array.from(waveformPeaks(samples, 4)).map((v) => Math.round(v * 10) / 10)).toEqual([-0.5, 0.1, 0, 0.9, -0.3, 0.4, 0, 0])
  })

  it('copes with more buckets than samples, silence and nothing at all', () => {
    expect(waveformPeaks(new Float32Array([0.5]), 3).length).toBe(6)
    expect(Array.from(waveformPeaks(new Float32Array(100), 2))).toEqual([0, 0, 0, 0])
    expect(waveformPeaks(new Float32Array(0), 4).every((v) => v === 0)).toBe(true)
    expect(waveformPeaks(new Float32Array([1]), 0).length).toBe(0)
  })

  it('clamps samples beyond full scale', () => {
    expect(Array.from(waveformPeaks(new Float32Array([3, -3]), 1))).toEqual([-1, 1])
  })
})

describe('notesRevealed', () => {
  const notes = [{ tMs: 0 }, { tMs: 1000 }, { tMs: 1000 }, { tMs: 5000 }, { tMs: 9000 }]

  it('counts notes up to the sweep position', () => {
    expect(notesRevealed(notes, 10_000, 0)).toBe(0)
    expect(notesRevealed(notes, 10_000, 0.05)).toBe(1)
    expect(notesRevealed(notes, 10_000, 0.1)).toBe(3)
    expect(notesRevealed(notes, 10_000, 0.6)).toBe(4)
    expect(notesRevealed(notes, 10_000, 1)).toBe(5)
  })

  it('never hides notes once the sweep has finished, and handles empty input', () => {
    expect(notesRevealed(notes, 5000, 1.5)).toBe(5)
    expect(notesRevealed([], 10_000, 0.5)).toBe(0)
    expect(notesRevealed(notes, 0, 0.5)).toBe(0)
  })
})

describe('stepStates', () => {
  it('marks earlier steps done and later ones still to do', () => {
    expect(stepStates('planning')).toEqual(['active', 'todo', 'todo', 'todo'])
    expect(stepStates('analysing')).toEqual(['done', 'done', 'active', 'todo'])
    expect(stepStates('ready')).toEqual(['done', 'done', 'done', 'active'])
  })
})

describe('typingStep', () => {
  it('types any brief out within the time allowed, and a short one no slower than before', () => {
    for (const length of [1, 40, 133, 420, 1000]) {
      const ticks = Math.ceil(length / typingStep(length))
      expect(ticks * TYPING_TICK_MS).toBeLessThanOrEqual(TYPING_MS)
    }
    expect(typingStep(40)).toBe(2)
    expect(typingStep(420)).toBe(7)
  })
})
