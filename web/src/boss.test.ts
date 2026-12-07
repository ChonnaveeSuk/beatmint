import { describe, expect, it } from 'vitest'
import { BossFight, RAGE_WARNING_MS, SPRITE_SIZE, bossName, bossSprite, formatHp, rageState, seededRandom } from './boss'

const HASH_A = `0x${'a1'.repeat(32)}`
const HASH_B = `0x${'7c'.repeat(32)}`

describe('boss sprite', () => {
  it('is the same for the same level and different for another', () => {
    const first = bossSprite(HASH_A)
    expect(bossSprite(HASH_A)).toEqual(first)
    const other = bossSprite(HASH_B)
    expect(Array.from(other.cells)).not.toEqual(Array.from(first.cells))
  })

  it('is mirrored, outlined, has eyes and leaves room around it', () => {
    for (let n = 0; n < 200; n++) {
      const { size, cells, palette } = bossSprite(`level-${n}`)
      expect(size).toBe(SPRITE_SIZE)
      expect(cells.length).toBe(size * size)
      let filled = 0
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const cell = cells[y * size + x]
          expect(cell).toBe(cells[y * size + (size - 1 - x)])
          expect(cell).toBeLessThan(palette.length)
          if (cell) filled++
        }
      }
      // A creature, not a speck and not a full square.
      expect(filled).toBeGreaterThan(50)
      expect(filled).toBeLessThan(size * size * 0.8)
      expect(Array.from(cells).filter((cell) => cell === 5).length).toBeGreaterThanOrEqual(2)
      expect(Array.from(cells).filter((cell) => cell === 6).length).toBe(2)
    }
  })

  it('takes many shapes and colours over many levels', () => {
    const shapes = new Set<string>()
    const colours = new Set<string>()
    for (let n = 0; n < 60; n++) {
      const sprite = bossSprite(`seed-${n}`)
      shapes.add(Array.from(sprite.cells).join(''))
      colours.add(sprite.palette[2])
    }
    expect(shapes.size).toBe(60)
    expect(colours.size).toBeGreaterThan(30)
  })
})

describe('boss name', () => {
  it('is fixed by the level and written in Thai', () => {
    expect(bossName(HASH_A)).toBe(bossName(HASH_A))
    expect(bossName(HASH_A)).toMatch(/^[฀-๿]+$/)
    const names = new Set(Array.from({ length: 80 }, (_, n) => bossName(`level-${n}`)))
    expect(names.size).toBeGreaterThan(20)
  })
})

describe('seeded random', () => {
  it('repeats for a seed and stays inside 0..1', () => {
    const a = seededRandom('x')
    const b = seededRandom('x')
    for (let i = 0; i < 100; i++) {
      const value = a()
      expect(value).toBe(b())
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })
})

describe('boss fight', () => {
  it('loses hit points with every hit and falls exactly once', () => {
    const fight = new BossFight(250)
    expect(fight.hp).toBe(250)
    expect(fight.share).toBe(1)
    expect(fight.hit(100)).toBe(false)
    expect(fight.hp).toBe(150)
    expect(fight.hit(70)).toBe(false)
    expect(fight.share).toBeCloseTo(0.32)
    expect(fight.defeated).toBe(false)
    expect(fight.hit(100)).toBe(true)
    expect(fight.hp).toBe(0)
    expect(fight.defeated).toBe(true)
    // Later hits still count as damage but the boss falls only once.
    expect(fight.hit(100)).toBe(false)
    expect(fight.damage).toBe(370)
    expect(fight.outcome('seed', 'ชื่อ')).toEqual({ name: 'ชื่อ', seed: 'seed', maxHp: 250, damage: 370, won: true })
  })

  it('is lost when the song ends with the boss standing', () => {
    const fight = new BossFight(1000)
    fight.hit(40)
    fight.hit(-5)
    expect(fight.outcome('s', 'n').won).toBe(false)
    expect(fight.damage).toBe(40)
  })

  it('never has zero hit points to start with', () => {
    expect(new BossFight(0).maxHp).toBe(1)
  })
})

describe('rage phase', () => {
  const rage = { startMs: 30_000, endMs: 38_000 }

  it('warns before it starts and ends on time', () => {
    expect(rageState(0, rage)).toBe('calm')
    expect(rageState(30_000 - RAGE_WARNING_MS - 1, rage)).toBe('calm')
    expect(rageState(30_000 - RAGE_WARNING_MS, rage)).toBe('warning')
    expect(rageState(29_999, rage)).toBe('warning')
    expect(rageState(30_000, rage)).toBe('rage')
    expect(rageState(37_999, rage)).toBe('rage')
    expect(rageState(38_000, rage)).toBe('calm')
  })

  it('gives at least a second of warning, and at most two', () => {
    expect(RAGE_WARNING_MS).toBeGreaterThanOrEqual(1000)
    expect(RAGE_WARNING_MS).toBeLessThanOrEqual(2000)
  })

  it('is always calm for a level without one', () => {
    expect(rageState(31_000, undefined)).toBe('calm')
    expect(rageState(31_000, null)).toBe('calm')
  })
})

describe('hp read-out', () => {
  it('groups thousands', () => {
    expect(formatHp(6500)).toBe('6,500')
    expect(formatHp(0)).toBe('0')
  })
})
