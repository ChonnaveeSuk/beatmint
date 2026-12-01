import { describe, expect, it } from 'vitest'
import { GRADE_TONES, comboMilestone, countdownDigit } from './sfx'

describe('comboMilestone', () => {
  it('fires once when a combo reaches 50 and 100', () => {
    expect(comboMilestone(49, 50)).toBe(50)
    expect(comboMilestone(50, 51)).toBeNull()
    expect(comboMilestone(99, 100)).toBe(100)
    expect(comboMilestone(100, 101)).toBeNull()
  })

  it('then every 100', () => {
    expect(comboMilestone(199, 200)).toBe(200)
    expect(comboMilestone(150, 151)).toBeNull()
    expect(comboMilestone(299, 300)).toBe(300)
  })

  it('stays quiet when the combo breaks or holds', () => {
    expect(comboMilestone(120, 0)).toBeNull()
    expect(comboMilestone(50, 50)).toBeNull()
    expect(comboMilestone(0, 1)).toBeNull()
  })

  it('fires once over a whole run of single steps', () => {
    const fired = []
    for (let combo = 1; combo <= 320; combo++) {
      const mark = comboMilestone(combo - 1, combo)
      if (mark) fired.push(mark)
    }
    expect(fired).toEqual([50, 100, 200, 300])
  })
})

describe('countdownDigit', () => {
  it('counts 3, 2, 1 through the end of the lead-in, then go', () => {
    expect(countdownDigit(-2500)).toBeNull()
    expect(countdownDigit(-2400)).toBe(3)
    expect(countdownDigit(-1601)).toBe(3)
    expect(countdownDigit(-1600)).toBe(2)
    expect(countdownDigit(-800)).toBe(1)
    expect(countdownDigit(-1)).toBe(1)
    expect(countdownDigit(0)).toBe(0)
    expect(countdownDigit(5000)).toBe(0)
  })
})

describe('GRADE_TONES', () => {
  it('has a tone for each grade and for a miss, short and quiet enough to sit under the song', () => {
    expect(GRADE_TONES).toHaveLength(4)
    for (const tone of GRADE_TONES) {
      expect(tone.seconds).toBeLessThanOrEqual(0.15)
      expect(tone.gain).toBeLessThanOrEqual(0.2)
      expect(tone.from).toBeGreaterThan(0)
      expect(tone.to).toBeGreaterThan(0)
    }
    // Better grades sound higher.
    expect(GRADE_TONES[0].from).toBeGreaterThan(GRADE_TONES[1].from)
    expect(GRADE_TONES[1].from).toBeGreaterThan(GRADE_TONES[2].from)
    expect(GRADE_TONES[2].from).toBeGreaterThan(GRADE_TONES[3].from)
  })
})
