import { describe, expect, it } from 'vitest'
import { formatCoin, isLoopback, joinUrl, playsInRound } from './host'

describe('joinUrl', () => {
  it('uses the address the host page was opened with when phones can reach it', () => {
    expect(joinUrl('http://192.168.1.20:4173', 'http://localhost:5173', 7)).toEqual({ url: 'http://192.168.1.20:4173/#/level/7', reachable: true })
    expect(joinUrl('https://beatmint.example/', null, 7).url).toBe('https://beatmint.example/#/level/7')
  })

  it('falls back to PUBLIC_BASE_URL when the host page is on localhost', () => {
    expect(joinUrl('http://localhost:4173', 'http://192.168.1.20:4173/', 3)).toEqual({ url: 'http://192.168.1.20:4173/#/level/3', reachable: true })
  })

  it('says so when no address would work from a phone', () => {
    expect(joinUrl('http://localhost:5173', 'http://127.0.0.1:5173', 3)).toEqual({ url: 'http://localhost:5173/#/level/3', reachable: false })
    expect(joinUrl('http://localhost:5173', 'not a url', 3).reachable).toBe(false)
    expect(joinUrl('http://localhost:5173', null, 3).reachable).toBe(false)
  })
})

describe('isLoopback', () => {
  it('knows the loopback names', () => {
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '[::1]']) expect(isLoopback(host)).toBe(true)
    for (const host of ['192.168.1.20', '10.0.0.5', 'beatmint.example', '12.7.0.1']) expect(isLoopback(host)).toBe(false)
  })
})

describe('playsInRound', () => {
  it('counts plays from the pool', () => {
    expect(playsInRound(0n, 1_000_000n)).toBe(0)
    expect(playsInRound(300_000n, 1_000_000n)).toBe(1)
    expect(playsInRound(15_000_000n, 1_000_000n)).toBe(50)
    expect(playsInRound(5n, 0n)).toBe(0)
  })
})

describe('formatCoin', () => {
  it('shows three decimals, rounded down', () => {
    expect(formatCoin(0n)).toBe('0.000')
    expect(formatCoin(1_234_567_890_000_000_000n)).toBe('1.234')
    expect(formatCoin(499_999_999_999_999_999n)).toBe('0.499')
    expect(formatCoin(12n * 10n ** 18n)).toBe('12.000')
  })
})
