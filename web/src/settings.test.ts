import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, clampOffset, parseSettings } from './settings'

describe('parseSettings', () => {
  it('falls back to defaults for missing or broken data', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(parseSettings('{not json')).toEqual(DEFAULT_SETTINGS)
  })

  it('keeps valid values and clamps out-of-range ones', () => {
    expect(parseSettings('{"offsetMs":42,"travelMs":900,"debug":true}')).toEqual({ offsetMs: 42, travelMs: 900, debug: true })
    expect(parseSettings('{"offsetMs":9999,"travelMs":1}')).toEqual({ offsetMs: 300, travelMs: 500, debug: false })
  })

  it('ignores fields of the wrong type', () => {
    expect(parseSettings('{"offsetMs":"12","debug":"yes"}')).toEqual(DEFAULT_SETTINGS)
  })
})

describe('clampOffset', () => {
  it('rounds and limits to ±300 ms', () => {
    expect(clampOffset(12.6)).toBe(13)
    expect(clampOffset(-450)).toBe(-300)
  })
})
