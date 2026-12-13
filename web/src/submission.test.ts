import { describe, expect, it } from 'vitest'
import { autoSubmitClaimed, autoSubmitKey, claimAutoSubmit, submitBlocker } from './submission'

describe('submitBlocker', () => {
  it('lets a normal run through', () => {
    expect(submitBlocker({ auto: false, debug: false })).toBeNull()
  })

  it('blocks AUTO PLAY', () => {
    expect(submitBlocker({ auto: true, debug: false })).toMatch(/AUTO/)
  })

  it('blocks debug-mode runs', () => {
    expect(submitBlocker({ auto: false, debug: true })).toMatch(/debug/)
  })

  it('names AUTO first when both apply', () => {
    expect(submitBlocker({ auto: true, debug: true })).toMatch(/AUTO/)
  })
})

describe('claimAutoSubmit', () => {
  const memory = () => {
    const items = new Map<string, string>()
    return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) }
  }

  it('a play is sent by itself once: not again when its result is shown again', () => {
    const store = memory()
    const key = autoSubmitKey(31337, '0xABC', 7)
    expect(autoSubmitClaimed(key, store)).toBe(false)
    expect(claimAutoSubmit(key, store)).toBe(true)
    expect(autoSubmitClaimed(key, store)).toBe(true)
    expect(claimAutoSubmit(key, store)).toBe(false)
    expect(claimAutoSubmit(autoSubmitKey(31337, '0xabc', 8), store)).toBe(true)
  })

  it('nor after a reload, which forgets the page but not the browser', () => {
    const store = memory()
    store.setItem(autoSubmitKey(25925, '0xdef', 3), '1700000000000')
    expect(autoSubmitClaimed(autoSubmitKey(25925, '0xdef', 3), store)).toBe(true)
    expect(claimAutoSubmit(autoSubmitKey(25925, '0xdef', 3), store)).toBe(false)
  })

  it('without storage, still once per page', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    const key = autoSubmitKey(1, '0x1', 1)
    expect(claimAutoSubmit(key, broken)).toBe(true)
    expect(claimAutoSubmit(key, broken)).toBe(false)
    expect(claimAutoSubmit(autoSubmitKey(1, '0x1', 2), null)).toBe(true)
  })

  it('keys a play by chain, vault and play id', () => {
    expect(autoSubmitKey(25925, '0xAbC', 12)).toBe('beatmint.autosubmit.25925.0xabc.12')
  })
})
