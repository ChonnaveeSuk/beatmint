import { describe, expect, it } from 'vitest'
import { qrPath, qrSvg } from './qr'

describe('qrPath', () => {
  it('makes a square code with the three finder patterns', () => {
    const { size, path } = qrPath('http://192.168.1.20:4173/#/level/12')
    expect(size).toBeGreaterThanOrEqual(21)
    expect((size - 17) % 4).toBe(0)
    const dark = new Set(path.match(/M\d+ \d+/g))
    // Corners of the finder patterns: top-left, top-right, bottom-left.
    for (const [x, y] of [[0, 0], [6, 6], [size - 1, 0], [size - 7, 6], [0, size - 1], [6, size - 7]]) expect(dark.has(`M${x} ${y}`)).toBe(true)
    // The ring just inside each finder's border is light.
    expect(dark.has('M1 1')).toBe(false)
    // The bottom-right corner has no finder pattern.
    expect(dark.has(`M${size - 7} ${size - 7}`) && dark.has(`M${size - 1} ${size - 7}`) && dark.has(`M${size - 7} ${size - 1}`)).toBe(false)
  })

  it('is the same every time and differs between texts', () => {
    expect(qrPath('a/#/level/1')).toEqual(qrPath('a/#/level/1'))
    expect(qrPath('a/#/level/1').path).not.toBe(qrPath('a/#/level/2').path)
  })

  it('grows for longer text', () => {
    expect(qrPath('x'.repeat(200)).size).toBeGreaterThan(qrPath('x').size)
  })
})

describe('qrSvg', () => {
  it('is a standalone black-on-white SVG', () => {
    const svg = qrSvg('hello')
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
    expect(svg).toContain('fill="#fff"')
    expect(svg).toContain('fill="#000"')
  })
})
