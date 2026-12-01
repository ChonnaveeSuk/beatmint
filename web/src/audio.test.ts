import { describe, expect, it } from 'vitest'
import { encodeWav } from './audio'

describe('encodeWav', () => {
  it('writes a 16-bit mono PCM header and clamps samples', () => {
    const wav = new DataView(encodeWav(new Float32Array([0, 0.5, -1, 2]), 44100))
    const tag = (offset: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => wav.getUint8(offset + i)))
    expect(wav.byteLength).toBe(44 + 8)
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
    expect(wav.getUint32(4, true)).toBe(36 + 8)
    expect(wav.getUint16(20, true)).toBe(1)
    expect(wav.getUint16(22, true)).toBe(1)
    expect(wav.getUint32(24, true)).toBe(44100)
    expect(wav.getUint32(28, true)).toBe(88200)
    expect(wav.getUint16(34, true)).toBe(16)
    expect(wav.getUint32(40, true)).toBe(8)
    expect([0, 1, 2, 3].map((i) => wav.getInt16(44 + i * 2, true))).toEqual([0, 16384, -32767, 32767])
  })
})
