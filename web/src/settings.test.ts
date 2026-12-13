import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, clampOffset, effectsLevel, parseSettings, resolveOffsetMs, shouldOfferCalibration } from './settings'

describe('parseSettings', () => {
  it('falls back to defaults for missing or broken data', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(parseSettings('{not json')).toEqual(DEFAULT_SETTINGS)
  })

  it('keeps valid values and clamps out-of-range ones', () => {
    expect(parseSettings('{"offsetMs":42,"travelMs":900,"debug":true}')).toEqual({ offsetMs: 42, calibrated: true, travelMs: 900, debug: true, preciseClock: false, sfx: true, voice: true, vibrate: true, effects: null, calibrateAsked: false })
    expect(parseSettings('{"offsetMs":9999,"travelMs":1}')).toEqual({ offsetMs: 300, calibrated: true, travelMs: 500, debug: false, preciseClock: false, sfx: true, voice: true, vibrate: true, effects: null, calibrateAsked: false })
  })

  it('keeps the precise clock off unless it was switched on', () => {
    expect(parseSettings('{"preciseClock":true}').preciseClock).toBe(true)
    expect(parseSettings('{"preciseClock":"yes"}').preciseClock).toBe(false)
    expect(parseSettings('{}').preciseClock).toBe(false)
    // Sound effects are on unless switched off.
    expect(parseSettings('{}').sfx).toBe(true)
    expect(parseSettings('{"sfx":false}').sfx).toBe(false)
    expect(parseSettings('{"sfx":"no"}').sfx).toBe(true)
    expect(parseSettings('{}').voice).toBe(true)
    expect(parseSettings('{"voice":false}').voice).toBe(false)
    expect(parseSettings('{}').vibrate).toBe(true)
    expect(parseSettings('{"vibrate":false}').vibrate).toBe(false)
    expect(parseSettings('{}').effects).toBe(null)
    expect(parseSettings('{"effects":"lite"}').effects).toBe('lite')
    expect(parseSettings('{"effects":"full"}').effects).toBe('full')
    expect(parseSettings('{"effects":"max"}').effects).toBe(null)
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

describe('resolveOffsetMs', () => {
  it('uses the reported output latency until the player has calibrated', () => {
    expect(resolveOffsetMs(DEFAULT_SETTINGS, 0.0427)).toBe(43)
    expect(resolveOffsetMs(DEFAULT_SETTINGS, 0.18)).toBe(180)
  })

  it('uses the calibrated value as-is, because calibration already includes output latency', () => {
    const calibrated = { ...DEFAULT_SETTINGS, offsetMs: 61, calibrated: true }
    expect(resolveOffsetMs(calibrated, 0.18)).toBe(61)
    expect(resolveOffsetMs({ ...calibrated, offsetMs: 0 }, 0.18)).toBe(0)
  })

  it('falls back to zero when the browser reports nothing usable', () => {
    expect(resolveOffsetMs(DEFAULT_SETTINGS, undefined)).toBe(0)
    expect(resolveOffsetMs(DEFAULT_SETTINGS, Number.NaN)).toBe(0)
    expect(resolveOffsetMs(DEFAULT_SETTINGS, -1)).toBe(0)
  })

  it('treats a saved explicit calibrated flag as authoritative', () => {
    expect(parseSettings('{"offsetMs":0,"calibrated":true}').calibrated).toBe(true)
    expect(parseSettings('{"offsetMs":0}').calibrated).toBe(false)
  })
})

describe('shouldOfferCalibration', () => {
  it('offers once to a player who has never calibrated', () => {
    expect(shouldOfferCalibration(DEFAULT_SETTINGS, false)).toBe(true)
    expect(shouldOfferCalibration({ ...DEFAULT_SETTINGS, calibrateAsked: true }, false)).toBe(false)
    expect(shouldOfferCalibration({ ...DEFAULT_SETTINGS, calibrated: true }, false)).toBe(false)
  })
  it('never interrupts auto play', () => {
    expect(shouldOfferCalibration(DEFAULT_SETTINGS, true)).toBe(false)
  })
  it('remembers the answer across visits', () => {
    expect(parseSettings(JSON.stringify({ calibrateAsked: true })).calibrateAsked).toBe(true)
    expect(parseSettings(JSON.stringify({ calibrateAsked: 'yes' })).calibrateAsked).toBe(false)
  })
})

describe('effects level', () => {
  it('is full unless the device asks for reduced motion, until the player picks', () => {
    expect(effectsLevel(DEFAULT_SETTINGS, false)).toBe('full')
    expect(effectsLevel(DEFAULT_SETTINGS, true)).toBe('lite')
    expect(effectsLevel({ ...DEFAULT_SETTINGS, effects: 'full' }, true)).toBe('full')
    expect(effectsLevel({ ...DEFAULT_SETTINGS, effects: 'lite' }, false)).toBe('lite')
  })
})
