import { describe, expect, it } from 'vitest'
import { MINTY_CHEER_MS, MINTY_FLINCH_MS, MINTY_JUMP_MS, MINTY_JUMP_PX, MINTY_POSES, MINTY_SIZE, type MintyFrame, mintyAt, mintyRows, newMintyCues } from './mascot'

const frame = (): MintyFrame => ({ pose: 'idle', dx: 0, dy: 0, rotation: 0, squash: 1 })

describe('Minty', () => {
  it('is 16 x 16 in every pose, outlined, with only colours it knows', () => {
    for (const pose of MINTY_POSES) {
      const rows = mintyRows(pose)
      expect(rows).toHaveLength(MINTY_SIZE)
      for (const row of rows) expect(row).toMatch(/^[.omldghewc]{16}$/)
      expect(rows.join('')).toContain('o')
    }
  })

  it('has a different picture for each pose', () => {
    const pictures = new Set(MINTY_POSES.map((pose) => mintyRows(pose).join('')))
    expect(pictures.size).toBe(MINTY_POSES.length)
  })

  it('sways one way on a beat and the other way on the next', () => {
    const cues = { ...newMintyCues(), beat: 4, sinceBeatMs: 0, beatPhase: 0 }
    const a = frame()
    mintyAt(1000, cues, a)
    expect(a.pose).toBe('idle')
    const b = frame()
    mintyAt(1000, { ...cues, beat: 5 }, b)
    expect(Math.sign(a.rotation)).toBe(-Math.sign(b.rotation))
    expect(a.squash).toBeLessThan(1)
  })

  it('jumps on a PERFECT and lands', () => {
    const cues = { ...newMintyCues(), jumpAt: 1000 }
    const up = frame()
    mintyAt(1000 + MINTY_JUMP_MS / 2, cues, up)
    expect(up.pose).toBe('jump')
    expect(up.dy).toBeCloseTo(-MINTY_JUMP_PX)
    const down = frame()
    mintyAt(1000 + MINTY_JUMP_MS, cues, down)
    expect(down.pose).toBe('idle')
    expect(down.dy).toBe(0)
  })

  it('flinches on a miss, before anything but the cheer', () => {
    const cues = { ...newMintyCues(), jumpAt: 990, missAt: 1000, fever: true }
    const now = frame()
    mintyAt(1050, cues, now)
    expect(now.pose).toBe('flinch')
    mintyAt(1000 + MINTY_FLINCH_MS, { ...cues, fever: false, jumpAt: -Infinity }, now)
    expect(now.pose).toBe('idle')
  })

  it('dances from one arm to the other on the beats of a fever, still jumping on a PERFECT', () => {
    const cues = { ...newMintyCues(), fever: true, beat: 2, sinceBeatMs: 400, beatPhase: 0.8 }
    const a = frame()
    mintyAt(5000, cues, a)
    const b = frame()
    mintyAt(5000, { ...cues, beat: 3 }, b)
    expect(new Set([a.pose, b.pose])).toEqual(new Set(['danceL', 'danceR']))
    const jumping = frame()
    mintyAt(5000, { ...cues, jumpAt: 5000 - MINTY_JUMP_MS / 2 }, jumping)
    expect(jumping.pose).toMatch(/^dance/)
    expect(jumping.dy).toBeLessThan(-MINTY_JUMP_PX + 0.01)
  })

  it('throws its arms up when the boss falls, over a miss and a fever', () => {
    const cues = { ...newMintyCues(), cheerAt: 1000, missAt: 1100, fever: true }
    const now = frame()
    mintyAt(1200, cues, now)
    expect(now.pose).toBe('cheer')
    mintyAt(1000 + MINTY_CHEER_MS, { ...cues, missAt: -Infinity }, now)
    expect(now.pose).not.toBe('cheer')
  })
})
