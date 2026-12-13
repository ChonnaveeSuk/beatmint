import { describe, expect, it } from 'vitest'
import { GRADE_SIZE, LANE_FLASH_MS, RING_MS, SQUASH_MS, gradeHop, gradePop, laneFlash, receptorSquash, ringAt } from './flair'

describe('a hit', () => {
  it('squashes the receptor, springs it back past rest, and leaves it at rest', () => {
    expect(receptorSquash(0, true)).toBeCloseTo(0.78, 2)
    expect(Math.max(...[60, 80, 100, 120].map((t) => receptorSquash(t, true)))).toBeGreaterThan(1)
    expect(receptorSquash(SQUASH_MS, true)).toBe(1)
    expect(receptorSquash(-5, true)).toBe(1)
  })

  it('squashes it less in the light version', () => {
    expect(receptorSquash(0, false)).toBeGreaterThan(receptorSquash(0, true))
    expect(receptorSquash(0, false)).toBeLessThan(1)
  })

  it('throws a ring that grows and fades, smaller and fainter in the light version', () => {
    const at = new Float32Array(2)
    expect(ringAt(0, true, at)).toBe(true)
    const [startRadius, startAlpha] = at
    ringAt(RING_MS / 2, true, at)
    expect(at[0]).toBeGreaterThan(startRadius)
    expect(at[1]).toBeLessThan(startAlpha)
    expect(ringAt(RING_MS, true, at)).toBe(false)
    ringAt(100, false, at)
    const light = [...at]
    ringAt(100, true, at)
    expect(light[0]).toBeLessThan(at[0])
    expect(light[1]).toBeLessThan(at[1])
  })

  it('flashes the lane for about 100 ms', () => {
    expect(laneFlash(0, true)).toBeGreaterThan(0.2)
    expect(laneFlash(LANE_FLASH_MS / 2, true)).toBeLessThan(laneFlash(0, true))
    expect(laneFlash(LANE_FLASH_MS, true)).toBe(0)
    expect(laneFlash(0, false)).toBeLessThan(laneFlash(0, true))
  })

  it('shows PERFECT bigger than any other grade', () => {
    expect(GRADE_SIZE[0]).toBe(Math.max(...GRADE_SIZE))
  })

  it('pops the grade word past its size, bounces it, and settles', () => {
    expect(gradePop(50, true)).toBeCloseTo(1.35, 2)
    expect(Math.min(...[110, 130, 150].map((t) => gradePop(t, true)))).toBeLessThan(1)
    expect(gradePop(600, true)).toBeCloseTo(1, 2)
    expect(gradePop(0, false)).toBeCloseTo(1.12, 2)
    expect(gradePop(200, false)).toBe(1)
    expect(gradeHop(70, true)).toBeGreaterThan(5)
    expect(gradeHop(70, false)).toBe(0)
    expect(gradeHop(500, true)).toBe(0)
  })
})
