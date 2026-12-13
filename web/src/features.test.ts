import { describe, expect, it } from 'vitest'
import { NO_FEATURES, featuresFrom } from './features'

describe('feature flags', () => {
  it('are off unless the server says exactly true', () => {
    expect(featuresFrom({ bossMode: true })).toEqual({ bossMode: true, publicCreate: true })
    expect(featuresFrom({ bossMode: false })).toEqual(NO_FEATURES)
    expect(featuresFrom({ bossMode: 'true' })).toEqual(NO_FEATURES)
    expect(featuresFrom({ bossMode: 1 })).toEqual(NO_FEATURES)
    expect(featuresFrom({})).toEqual(NO_FEATURES)
    expect(featuresFrom(null)).toEqual(NO_FEATURES)
  })

  it('lets players make levels unless the server says exactly false', () => {
    expect(featuresFrom({ publicCreate: false }).publicCreate).toBe(false)
    for (const body of [{ publicCreate: true }, { publicCreate: 0 }, { publicCreate: 'false' }, {}, null]) {
      expect(featuresFrom(body).publicCreate).toBe(true)
    }
  })
})
