import { describe, expect, it } from 'vitest'
import { BUZZ_MS, Haptics, type Vibrator } from './haptics'

function phone(active = true) {
  const calls: number[] = []
  const device: Vibrator = {
    vibrate(pattern: number) {
      calls.push(pattern)
      return true
    },
    userActivation: { hasBeenActive: active },
  }
  return { device, calls }
}

describe('a buzz on a hit', () => {
  it('is very short: 15 ms at most', () => {
    expect(BUZZ_MS).toBeGreaterThan(0)
    expect(BUZZ_MS).toBeLessThanOrEqual(15)
  })

  it('vibrates once per hit when on', () => {
    const { device, calls } = phone()
    const haptics = new Haptics(true, device)
    expect(haptics.supported).toBe(true)
    expect(haptics.buzz()).toBe(true)
    expect(calls).toEqual([BUZZ_MS])
  })

  it('does nothing when switched off, and again when switched back on', () => {
    const { device, calls } = phone()
    const haptics = new Haptics(false, device)
    expect(haptics.buzz()).toBe(false)
    haptics.setEnabled(true)
    haptics.buzz()
    expect(calls).toEqual([BUZZ_MS])
  })

  it('skips without a word on a browser that cannot vibrate', () => {
    const haptics = new Haptics(true, {})
    expect(haptics.supported).toBe(false)
    expect(haptics.buzz()).toBe(false)
    expect(new Haptics(true, undefined).buzz()).toBe(false)
  })

  it('waits for the first touch, so the browser never refuses it', () => {
    const { device, calls } = phone(false)
    expect(new Haptics(true, device).buzz()).toBe(false)
    expect(calls).toEqual([])
  })

  it('never throws when the browser does', () => {
    const haptics = new Haptics(true, {
      vibrate() {
        throw new Error('blocked')
      },
    })
    expect(haptics.buzz()).toBe(false)
  })
})
