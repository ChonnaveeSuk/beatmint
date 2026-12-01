import { describe, expect, it } from 'vitest'
import { submitBlocker } from './submission'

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
