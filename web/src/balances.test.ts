import { describe, expect, it } from 'vitest'
// @ts-expect-error plain script without types
import { addressOf } from '../scripts/balances.mjs'

// Anvil's first well-known test key. Public; never holds real funds.
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

describe('addressOf (just balances)', () => {
  it('derives the address with or without 0x and surrounding space', () => {
    expect(addressOf(KEY)).toEqual({ address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' })
    expect(addressOf(`  ${KEY.slice(2)}\n`)).toEqual({ address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' })
  })

  it('says what is wrong without ever repeating the key', () => {
    const bad = ['', undefined, 'not-a-key', `${KEY}ff`, `0x${'0'.repeat(64)}`, `0x${'f'.repeat(64)}`]
    for (const value of bad) {
      const result = addressOf(value)
      expect(result.address).toBeUndefined()
      expect(result.problem).toBeTruthy()
      if (value) expect(JSON.stringify(result)).not.toContain(value.replace(/^0x/, ''))
    }
    expect(addressOf('').problem).toBe('not set')
  })
})
