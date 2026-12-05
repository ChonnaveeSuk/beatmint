import { describe, expect, it } from 'vitest'
import { OpeningMisses, formatAccuracy, shortAddress, songProgress } from './hud'

describe('songProgress', () => {
  it('is 0 through the lead-in and 1 after the end', () => {
    expect(songProgress(-2500, 30_000)).toBe(0)
    expect(songProgress(15_000, 30_000)).toBe(0.5)
    expect(songProgress(31_000, 30_000)).toBe(1)
  })
  it('does not divide by a missing length', () => {
    expect(songProgress(1000, 0)).toBe(0)
    expect(songProgress(1000, Number.NaN)).toBe(0)
  })
})

describe('formatAccuracy', () => {
  it('shows one decimal', () => {
    expect(formatAccuracy(9750, 12)).toBe('97.5%')
    expect(formatAccuracy(10_000, 1)).toBe('100.0%')
    expect(formatAccuracy(0, 3)).toBe('0.0%')
  })
  it('shows a placeholder before anything is judged', () => {
    expect(formatAccuracy(0, 0)).toBe('--.-%')
  })
})

describe('OpeningMisses', () => {
  it('asks for the hint on the fifth miss in a row, once', () => {
    const opening = new OpeningMisses()
    expect([1, 2, 3, 4].map(() => opening.miss())).toEqual([false, false, false, false])
    expect(opening.miss()).toBe(true)
    expect(opening.miss()).toBe(false)
  })
  it('counts several notes missed in one frame', () => {
    const opening = new OpeningMisses()
    expect(opening.miss(3)).toBe(false)
    expect(opening.miss(3)).toBe(true)
  })
  it('never hints once a note has been hit', () => {
    const opening = new OpeningMisses()
    opening.miss(4)
    expect(opening.hit()).toBe(false)
    expect([1, 2, 3, 4, 5, 6, 7].map(() => opening.miss())).not.toContain(true)
  })
  it('reports a showing hint to take down on the first hit', () => {
    const opening = new OpeningMisses()
    opening.miss(5)
    expect(opening.hit()).toBe(true)
    expect(opening.hit()).toBe(false)
  })
})

describe('shortAddress', () => {
  it('keeps both ends', () => {
    expect(shortAddress('0x5a6baDAF2E10a195020D99F46FCD3510bE73fdd5')).toBe('0x5a6b…fdd5')
    expect(shortAddress('short')).toBe('short')
  })
})
