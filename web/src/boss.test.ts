import { describe, expect, it } from 'vitest'
import { type BossLine, BossFight, HOUSE_LINES, castBoss, RAGE_WARNING_MS, SPRITE_SIZE, asForm, bossForm, bossName, bossSprite, formSize, formatHp, rageState, seededRandom, voiceFile } from './boss'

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

describe('castBoss', () => {
  const data = { name: 'ดีเจนีออน', personality: 'ขี้อวด', lines: { opening: 'มาเลย', half: 'โอ๊ย', victory: 'ข้าชนะ', defeat: 'ยอมแล้ว' }, voiced: ['opening', 'defeat'] as BossLine[] }

  it('keeps the server boss and points each recorded line at its file', () => {
    const cast = castBoss(data, '/api/levels/0xabc')
    expect(cast.name).toBe('ดีเจนีออน')
    expect(cast.lines.half).toBe('โอ๊ย')
    expect(cast.voice).toEqual({ opening: '/api/levels/0xabc/boss-opening.mp3', defeat: '/api/levels/0xabc/boss-defeat.mp3' })
  })

  it('has no voice without a place to fetch it from, or for a line it does not know', () => {
    expect(castBoss(data, null).voice).toEqual({})
    expect(castBoss({ ...data, voiced: ['shout' as BossLine] }, '/api/songs/x').voice).toEqual({})
  })

  it('falls back to the house lines when there is no boss or it is misshapen', () => {
    for (const broken of [null, undefined, { ...data, name: ' ' }, { ...data, lines: { ...data.lines, half: '' } }, { name: 'x' } as never]) {
      const cast = castBoss(broken, '/api/songs/x')
      expect(cast.name).toBeUndefined()
      expect(cast.lines).toBe(HOUSE_LINES)
      expect(cast.voice).toEqual({})
    }
  })

  it('the outcome carries the line for how the fight ended', () => {
    const cast = castBoss(data, '/api/songs/x')
    const lost = new BossFight(100)
    expect(lost.outcome('0x1', 'n', cast)).toMatchObject({ won: false, line: 'ข้าชนะ', voiceUrl: undefined })
    const won = new BossFight(100)
    won.hit(100)
    expect(won.outcome('0x1', 'n', cast)).toMatchObject({ won: true, line: 'ยอมแล้ว', voiceUrl: '/api/songs/x/boss-defeat.mp3' })
  })
})

describe('Boss Rush forms', () => {
  const lines = { opening: 'มาเลย', half: 'โอ๊ย', victory: 'ข้าชนะ', defeat: 'ยอมแล้ว' }
  const angry = { name: 'ดีเจนีออน ร่างคลั่ง', personality: 'โกรธ', lines: { ...lines, opening: 'ข้ากลับมาแล้ว' }, voiced: ['opening'] as BossLine[] }
  const last = { name: 'ดีเจนีออน ร่างสุดท้าย', personality: 'สวมมงกุฎ', lines: { ...lines, defeat: 'ทั้งห้องชนะทุกร่าง' }, voiced: ['defeat'] as BossLine[] }
  const data = { name: 'ดีเจนีออน', personality: 'ขี้อวด', lines, voiced: ['opening'] as BossLine[], forms: [angry, last] }

  it('a later form is the same creature grown: larger, mirrored, other colours, horns, and a crown on the last', () => {
    for (let n = 0; n < 40; n++) {
      const seed = `level-${n}`
      const first = bossSprite(seed)
      for (const form of [2, 3] as const) {
        const sprite = bossSprite(seed, form)
        expect(sprite.size).toBe(formSize(form))
        expect(sprite.size).toBeGreaterThan(SPRITE_SIZE)
        expect(bossSprite(seed, form)).toEqual(sprite)
        const filled = sprite.cells.filter((cell) => cell !== 0).length
        expect(filled).toBeGreaterThan(first.cells.filter((cell) => cell !== 0).length)
        for (let y = 0; y < sprite.size; y++) {
          for (let x = 0; x < sprite.size; x++) expect(sprite.cells[y * sprite.size + x]).toBe(sprite.cells[y * sprite.size + sprite.size - 1 - x])
        }
        expect(sprite.palette[2]).not.toBe(first.palette[2])
        expect(sprite.palette[6]).toBe('#ff1f3d')
        expect(sprite.cells.includes(7)).toBe(true)
        expect(sprite.cells.includes(8)).toBe(form === 3)
        for (const cell of sprite.cells) expect(cell === 0 || sprite.palette[cell]).toBeTruthy()
      }
    }
  })

  it('picks a form, and a form that is missing is the boss itself', () => {
    expect(bossForm(data, 1)).toBe(data)
    expect(bossForm(data, 2)).toBe(angry)
    expect(bossForm(data, 3)).toBe(last)
    const old = { name: 'เก่า', personality: '', lines }
    expect(bossForm(old, 3)).toBe(old)
    expect(bossForm(null, 2)).toBeNull()
    expect([asForm(2), asForm(3), asForm(4), asForm('2'), asForm(undefined)]).toEqual([2, 3, 1, 1, 1])
  })

  it("casts a form with its own lines and its own voice files", () => {
    expect(voiceFile(1, 'half')).toBe('boss-half.mp3')
    expect(voiceFile(3, 'defeat')).toBe('boss3-defeat.mp3')
    const cast = castBoss(data, '/api/levels/0xabc', 2)
    expect(cast.name).toBe('ดีเจนีออน ร่างคลั่ง')
    expect(cast.lines.opening).toBe('ข้ากลับมาแล้ว')
    expect(cast.voice).toEqual({ opening: '/api/levels/0xabc/boss2-opening.mp3' })
    expect(castBoss(data, '/api/levels/0xabc', 3).voice).toEqual({ defeat: '/api/levels/0xabc/boss3-defeat.mp3' })
    expect(castBoss(data, '/api/levels/0xabc').voice).toEqual({ opening: '/api/levels/0xabc/boss-opening.mp3' })
    // A misshapen later form is the first form, with the first form's voice.
    const broken = { ...data, forms: [{ ...angry, name: '' }, last] }
    expect(castBoss(broken, '/api/levels/0xabc', 2)).toMatchObject({ name: 'ดีเจนีออน', voice: { opening: '/api/levels/0xabc/boss-opening.mp3' } })
  })

  it('the outcome of a rush raid remembers the form, for its picture on the result screen', () => {
    const cast = { ...castBoss(data, '/x', 3), raid: { maxHp: 100, damage: 0 }, rush: { form: 3 as const, tier: 3, tiers: 3 } }
    const fight = new BossFight(100)
    fight.hit(100)
    expect(fight.outcome('0x1', 'n', cast)).toMatchObject({ form: 3, line: 'ทั้งห้องชนะทุกร่าง' })
    expect(new BossFight(100).outcome('0x1', 'n', castBoss(data, '/x')).form).toBeUndefined()
  })
})
