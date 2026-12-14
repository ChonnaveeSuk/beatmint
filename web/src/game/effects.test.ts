import { describe, expect, it } from 'vitest'
import { bossSprite } from '../boss'
import { PIXEL_POOL, ParticlePool, SPARK_POOL, cssColor, explosionSpecs, sparkSpec } from './effects'

const spec = (over: Partial<Parameters<ParticlePool['spawn']>[0]> = {}) => ({ x: 100, y: 200, vx: 0, vy: -100, gravity: 0, size: 6, lifeMs: 300, color: 0xff00ff, ...over })

describe('ParticlePool', () => {
  it('never holds more than its size: when every slot is busy the oldest is reused', () => {
    const pool = new ParticlePool(4)
    for (let n = 0; n < 10; n++) pool.spawn(spec({ x: n }), 1000 + n)
    expect(pool.liveCount(1010)).toBe(4)
    const point = new Float32Array(4)
    const xs = [0, 1, 2, 3].map((i) => (pool.at(i, 1010, point) ? point[0] : null))
    expect(xs.sort()).toEqual([6, 7, 8, 9])
  })

  it('places a particle by its age alone, and lets it go at the end of its life', () => {
    const pool = new ParticlePool(2)
    const i = pool.spawn(spec({ vx: 100, vy: -200, gravity: 400, lifeMs: 500 }), 1000)
    const point = new Float32Array(4)
    expect(pool.at(i, 999, point)).toBe(false)
    expect(pool.at(i, 1000, point)).toBe(true)
    expect([...point]).toEqual([100, 200, 1, 6])
    expect(pool.at(i, 1250, point)).toBe(true)
    // 0.25 s: x + 25, y - 50 + 12.5; alpha 1 - 0.5²; size 6 * (1 - 0.3).
    expect(point[0]).toBeCloseTo(125)
    expect(point[1]).toBeCloseTo(162.5)
    expect(point[2]).toBeCloseTo(0.75)
    expect(point[3]).toBeCloseTo(4.2)
    expect(pool.at(i, 1500, point)).toBe(false)
    expect(pool.liveCount(1500)).toBe(0)
  })

  it('starts empty', () => {
    expect(new ParticlePool(SPARK_POOL).liveCount(0)).toBe(0)
  })
})

describe('sparkSpec', () => {
  it('throws bigger, faster and more sparks the better the hit', () => {
    const [perfect, great, good] = [0, 1, 2].map((grade) => sparkSpec(grade, true))
    expect(perfect.count).toBeGreaterThan(great.count)
    expect(great.count).toBeGreaterThan(good.count)
    expect(perfect.size).toBeGreaterThan(great.size)
    expect(great.size).toBeGreaterThan(good.size)
    expect(perfect.speed).toBeGreaterThan(good.speed)
    expect(sparkSpec(3, true).count).toBe(0)
  })

  it('keeps the pool big enough for a fast run: ten perfect hits a second never overflow it', () => {
    const perfect = sparkSpec(0, true)
    expect((perfect.count * 10 * perfect.lifeMs) / 1000).toBeLessThanOrEqual(SPARK_POOL)
  })

  it('throws a third as many, barely moving, when the player asked for reduced motion', () => {
    for (const grade of [0, 1, 2]) {
      const full = sparkSpec(grade, true)
      const calm = sparkSpec(grade, false)
      expect(calm.count).toBe(Math.ceil(full.count / 3))
      expect(calm.speed).toBeLessThan(full.speed * 0.5)
    }
  })
})

describe('cssColor', () => {
  it('reads the colours boss.ts writes', () => {
    expect(cssColor('#05030f')).toBe(0x05030f)
    expect(cssColor('#FFFFFF')).toBe(0xffffff)
    expect(cssColor('hsl(0 100% 50%)')).toBe(0xff0000)
    expect(cssColor('hsl(120 100% 50%)')).toBe(0x00ff00)
    expect(cssColor('hsl(240 100% 50%)')).toBe(0x0000ff)
    // (64, 176, 231) by the usual HSL formula.
    expect(cssColor('hsl(200 78% 58%)')).toBe(0x40b0e7)
    expect(cssColor('rebeccapurple')).toBe(0xffffff)
  })
})

describe('explosionSpecs', () => {
  const sprite = bossSprite('0xabc')
  const rect = { x: 40, y: 70, width: 96, height: 96 }
  const specs = explosionSpecs(sprite, rect)

  it('makes one particle per coloured pixel, never more than the pool, none for the outline', () => {
    const coloured = [...sprite.cells].filter((cell) => cell !== 0 && cell !== 1 && cell !== 6).length
    expect(specs.length).toBe(coloured)
    expect(specs.length).toBeGreaterThan(30)
    expect(specs.length).toBeLessThanOrEqual(PIXEL_POOL)
  })

  it('starts each particle on its pixel, a little bigger than it, and flings it out', () => {
    for (const particle of specs) {
      expect(particle.x).toBeGreaterThanOrEqual(rect.x)
      expect(particle.x).toBeLessThanOrEqual(rect.x + rect.width)
      expect(particle.y).toBeGreaterThanOrEqual(rect.y)
      expect(particle.y).toBeLessThanOrEqual(rect.y + rect.height)
      expect(particle.size).toBeCloseTo(9.6)
      // Out from the middle at 160 px/s or more, before the upward push of 180 px/s.
      expect(Math.hypot(particle.vx, particle.vy + 180)).toBeGreaterThanOrEqual(159)
    }
    const left = specs.filter((p) => p.x < rect.x + rect.width / 2)
    expect(left.every((p) => p.vx <= 0) || left.filter((p) => p.vx < 0).length > left.length * 0.8).toBe(true)
  })

  it('is the same burst for the same boss', () => {
    expect(explosionSpecs(sprite, rect)).toEqual(specs)
  })
})
