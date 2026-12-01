import { describe, expect, it } from 'vitest'
import { explainError, formatUsdt, sameAddress, shortAddress, txUrl } from './format'

describe('formatUsdt', () => {
  it('shows six-decimal units without trailing zeros', () => {
    expect(formatUsdt(0n)).toBe('0')
    expect(formatUsdt(1_000_000n)).toBe('1')
    expect(formatUsdt(700_000n)).toBe('0.7')
    expect(formatUsdt(1n)).toBe('0.000001')
    expect(formatUsdt(123_456_789n)).toBe('123.456789')
    expect(formatUsdt(-1_500_000n)).toBe('-1.5')
  })

  it('stays exact for amounts beyond what a double can hold', () => {
    expect(formatUsdt(123_456_789_012_345_678_901_234n)).toBe('123456789012345678.901234')
  })
})

describe('txUrl', () => {
  it('links to the explorer when there is one', () => {
    expect(txUrl('https://testnet.kubscan.com', '0xabc')).toBe('https://testnet.kubscan.com/tx/0xabc')
    expect(txUrl('https://testnet.kubscan.com/', '0xabc')).toBe('https://testnet.kubscan.com/tx/0xabc')
  })

  it('gives no link on a chain without an explorer', () => {
    expect(txUrl('', '0xabc')).toBeNull()
  })
})

describe('addresses', () => {
  it('compares without regard to checksum case', () => {
    expect(sameAddress('0xAbC', '0xabc')).toBe(true)
    expect(sameAddress('0xabc', '0xabd')).toBe(false)
    expect(sameAddress(undefined, undefined)).toBe(false)
  })

  it('shortens for display', () => {
    expect(shortAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8')).toBe('0x7099…79C8')
  })
})

describe('explainError', () => {
  it('translates contract errors', () => {
    expect(explainError(new Error('execution reverted: RoundTooYoung(1700000000)'))).toMatch(/ยังปิดไม่ได้/)
    expect(explainError(new Error('NotWinner()'))).toMatch(/อันดับ 1/)
  })

  it('recognises a cancelled wallet prompt and an empty gas balance', () => {
    expect(explainError(new Error('User rejected the request.'))).toBe('ยกเลิกใน wallet')
    expect(explainError(new Error('insufficient funds for gas * price + value'))).toMatch(/tKUB/)
  })

  it('falls back to the first line of the message', () => {
    expect(explainError(new Error('something odd\nstack line'))).toBe('something odd')
    expect(explainError('plain text')).toBe('plain text')
  })
})
