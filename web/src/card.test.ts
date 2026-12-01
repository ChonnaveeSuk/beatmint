import { describe, expect, it } from 'vitest'
import { cardFileName, wrapText } from './card'

describe('cardFileName', () => {
  it('makes a safe png name and keeps Thai', () => {
    expect(cardFileName('Night Drive')).toBe('beatmint-Night-Drive.png')
    expect(cardFileName('เพลงแมวเต้น')).toBe('beatmint-เพลงแมวเต้น.png')
  })

  it('strips path and reserved characters', () => {
    expect(cardFileName('../../etc/passwd')).toBe('beatmint-etc-passwd.png')
    expect(cardFileName('a:b*c?"d<e>f|g\\h')).toBe('beatmint-a-b-c-d-e-f-g-h.png')
    expect(cardFileName('line\nbreak\u0000')).toBe('beatmint-line-break.png')
  })

  it('never returns an empty or endless name', () => {
    expect(cardFileName('   ')).toBe('beatmint-result.png')
    expect(cardFileName('///')).toBe('beatmint-result.png')
    expect(cardFileName('x'.repeat(500)).length).toBeLessThanOrEqual('beatmint-.png'.length + 60)
  })
})

describe('wrapText', () => {
  const measure = (text: string) => text.length * 10

  it('leaves short text on one line', () => {
    expect(wrapText('night drive', 200, 2, measure)).toEqual(['night drive'])
  })

  it('breaks at a space when there is one late enough in the line', () => {
    expect(wrapText('synthwave night drive', 150, 2, measure)).toEqual(['synthwave night', 'drive'])
  })

  it('breaks mid-run for text without spaces, such as Thai', () => {
    expect(wrapText('กกกกกกกกกกกก', 50, 3, measure)).toEqual(['กกกกก', 'กกกกก', 'กก'])
  })

  it('ends with an ellipsis when the text does not fit the lines allowed', () => {
    const lines = wrapText('a'.repeat(100), 100, 2, measure)
    expect(lines).toHaveLength(2)
    expect(lines[1].endsWith('…')).toBe(true)
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(100)
  })

  it('returns nothing for empty text', () => {
    expect(wrapText('   ', 100, 2, measure)).toEqual([])
  })
})
