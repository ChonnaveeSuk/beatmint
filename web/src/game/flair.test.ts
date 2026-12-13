import { describe, expect, it } from 'vitest'
import { FEVER_COMBO, GLOW_COMBO, GRADE_SIZE, LANE_DARK_MS, LANE_FLASH_MS, MISS_EDGE_MS, RING_MS, SQUASH_MS, addRgb, beatAccent, beatOnGrid, beatPulse, comboGlow, feverPop, gradeHop, gradePop, laneDark, laneFlash, missEdge, receptorSquash, ringAt } from './flair'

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

describe('the beat', () => {
  it('reads the beatmap grid: time since the last beat and its number', () => {
    const at = new Float64Array(2)
    // 120 BPM, first beat at 100 ms: a beat every 500 ms.
    expect(beatOnGrid(1350, 12000, 100, at)).toBe(true)
    expect(at[0]).toBeCloseTo(250)
    expect(at[1]).toBe(2)
    expect(beatOnGrid(1350, 0, 100, at)).toBe(false)
  })

  it('makes the first beat of each bar of four the strongest', () => {
    expect([0, 1, 2, 3, 4, -4].map(beatAccent)).toEqual([1, 0.55, 0.55, 0.55, 1, 1])
  })

  it('lights on the beat and fades before the next', () => {
    expect(beatPulse(0)).toBe(1)
    expect(beatPulse(250)).toBeLessThan(0.15)
    expect(beatPulse(-1)).toBe(0)
  })
})

describe('the combo', () => {
  it('lights the lane edges from 20 in a row, fully by 50', () => {
    expect(comboGlow(19)).toBe(0)
    expect(comboGlow(GLOW_COMBO)).toBeGreaterThan(0.4)
    expect(comboGlow(35)).toBeLessThan(1)
    expect(comboGlow(FEVER_COMBO)).toBe(1)
    expect(comboGlow(400)).toBe(1)
  })

  it('brings FEVER! in big and settles it', () => {
    expect(feverPop(0)).toBeCloseTo(1.8)
    expect(feverPop(600)).toBeCloseTo(1, 2)
  })
})

describe('a miss', () => {
  it('flashes the screen edges red and lets them fade', () => {
    expect(missEdge(0)).toBeCloseTo(0.6)
    expect(missEdge(MISS_EDGE_MS / 2)).toBeLessThan(missEdge(0))
    expect(missEdge(MISS_EDGE_MS)).toBe(0)
    expect(missEdge(-1)).toBe(0)
  })

  it('darkens the lane for about 150 ms, never so much that a note there is lost', () => {
    expect(laneDark(0)).toBeLessThanOrEqual(0.5)
    expect(laneDark(0)).toBeGreaterThan(0.3)
    expect(laneDark(LANE_DARK_MS)).toBe(0)
  })
})

describe('a colour added to the background', () => {
  it('adds channel by channel and stops at white', () => {
    expect(addRgb(0x0d0a1f, 0xff3d81, 0)).toBe(0x0d0a1f)
    // 0x0d + 25.5, 0x0a + 6.1, 0x1f + 12.9, rounded.
    expect(addRgb(0x0d0a1f, 0xff3d81, 0.1)).toBe(0x27102c)
    expect(addRgb(0x808080, 0xffffff, 1)).toBe(0xffffff)
  })
})
