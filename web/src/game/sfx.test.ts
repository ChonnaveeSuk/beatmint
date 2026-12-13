import { describe, expect, it } from 'vitest'
import { GRADE_SFX, MASTER, MIX, SFX_NAMES, Sfx, comboMilestone, comboStep, countdownDigit, parseSfxManifest, soundStart } from './sfx'
import { SYNTH_NAMES, synthSeconds, synthesize } from './sfxSynth'

describe('comboMilestone', () => {
  it('fires once when a combo reaches 50 and 100', () => {
    expect(comboMilestone(49, 50)).toBe(50)
    expect(comboMilestone(50, 51)).toBeNull()
    expect(comboMilestone(99, 100)).toBe(100)
    expect(comboMilestone(100, 101)).toBeNull()
  })

  it('then every 100', () => {
    expect(comboMilestone(199, 200)).toBe(200)
    expect(comboMilestone(150, 151)).toBeNull()
    expect(comboMilestone(299, 300)).toBe(300)
  })

  it('stays quiet when the combo breaks or holds', () => {
    expect(comboMilestone(120, 0)).toBeNull()
    expect(comboMilestone(50, 50)).toBeNull()
    expect(comboMilestone(0, 1)).toBeNull()
  })

  it('fires once over a whole run of single steps', () => {
    const fired = []
    for (let combo = 1; combo <= 320; combo++) {
      const mark = comboMilestone(combo - 1, combo)
      if (mark) fired.push(mark)
    }
    expect(fired).toEqual([50, 100, 200, 300])
  })
})

describe('comboStep', () => {
  it('fires on every tenth note in a row, once each', () => {
    const fired = []
    for (let combo = 1; combo <= 45; combo++) {
      const step = comboStep(combo - 1, combo)
      if (step) fired.push(step)
    }
    expect(fired).toEqual([10, 20, 30, 40])
  })

  it('stays quiet when the combo breaks, holds, or restarts below 10', () => {
    expect(comboStep(19, 0)).toBeNull()
    expect(comboStep(20, 20)).toBeNull()
    expect(comboStep(0, 9)).toBeNull()
    expect(comboStep(0, 10)).toBe(10)
  })
})

describe('countdownDigit', () => {
  it('counts 3, 2, 1 through the end of the lead-in, then go', () => {
    expect(countdownDigit(-2500)).toBeNull()
    expect(countdownDigit(-2400)).toBe(3)
    expect(countdownDigit(-1601)).toBe(3)
    expect(countdownDigit(-1600)).toBe(2)
    expect(countdownDigit(-800)).toBe(1)
    expect(countdownDigit(-1)).toBe(1)
    expect(countdownDigit(0)).toBe(0)
    expect(countdownDigit(5000)).toBe(0)
  })
})

describe('the game’s own sounds', () => {
  const RATE = 48_000

  it('cover every effect, each grade and the countdown', () => {
    for (const name of SFX_NAMES) expect(SYNTH_NAMES).toContain(name)
    expect(SYNTH_NAMES).toEqual(expect.arrayContaining(['tick', 'go']))
    expect(GRADE_SFX).toEqual(['hit-perfect', 'hit-great', 'hit-good', 'miss'])
  })

  it('are no longer than the files would be: 0.5 s, 2 s for the boss raging and falling', () => {
    for (const name of SYNTH_NAMES) {
      const limit = name === 'boss-rage' || name === 'boss-defeated' ? 2 : 0.5
      expect(synthSeconds(name), name).toBeLessThanOrEqual(limit)
      expect(synthesize(name, RATE).length, name).toBe(Math.ceil(synthSeconds(name) * RATE))
    }
  })

  it('are heard from their first 2 ms: no silence before the sound', () => {
    for (const name of SYNTH_NAMES) {
      const samples = synthesize(name, RATE)
      const first = samples.findIndex((sample) => Math.abs(sample) > 0.05)
      expect(first, name).toBeGreaterThanOrEqual(0)
      expect(first / RATE, name).toBeLessThan(0.002)
      expect(soundStart(samples, RATE), name).toBeLessThan(0.002)
    }
  })

  it('stay well under the song: no sample above 0.6 before the mix, under 0.25 after it', () => {
    for (const name of SYNTH_NAMES) {
      const samples = synthesize(name, RATE)
      let peak = 0
      for (const sample of samples) {
        expect(Number.isFinite(sample)).toBe(true)
        peak = Math.max(peak, Math.abs(sample))
      }
      expect(peak, name).toBeLessThanOrEqual(0.6)
      expect(peak * MIX[name] * MASTER, name).toBeLessThan(0.25)
    }
  })

  it('are the same samples every time', () => {
    expect(synthesize('boss-defeated', RATE)).toEqual(synthesize('boss-defeated', RATE))
  })

  it('sound higher the better the hit', () => {
    // Zero crossings in the first 40 ms stand for the pitch.
    const crossings = (name: 'hit-perfect' | 'hit-great' | 'hit-good') => {
      const samples = synthesize(name, RATE).subarray(0, RATE * 0.04)
      let count = 0
      for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 !== samples[i] < 0) count++
      return count
    }
    expect(crossings('hit-perfect')).toBeGreaterThan(crossings('hit-great'))
    expect(crossings('hit-great')).toBeGreaterThan(crossings('hit-good'))
  })
})

describe('parseSfxManifest', () => {
  it('keeps known sounds with plain file names and a sane gain', () => {
    const entries = parseSfxManifest({
      model: 'eleven_text_to_sound_v3',
      sounds: [
        { name: 'hit-perfect', file: 'hit-perfect.mp3', seconds: 0.42, gain: 1.4 },
        { name: 'combo', file: 'combo.mp3' },
        { name: 'miss', file: '../../etc/passwd' },
        { name: 'explosion', file: 'explosion.mp3' },
        { name: 'hit-perfect', file: 'again.mp3' },
        { name: 'boss-rage', file: 'boss-rage.mp3', gain: 1e9 },
        null,
      ],
    })
    expect(entries).toEqual([
      { name: 'hit-perfect', file: 'hit-perfect.mp3', gain: 1.4 },
      { name: 'combo', file: 'combo.mp3', gain: 1 },
      { name: 'boss-rage', file: 'boss-rage.mp3', gain: 4 },
    ])
  })

  it('is empty for anything that is not a manifest', () => {
    expect(parseSfxManifest(null)).toEqual([])
    expect(parseSfxManifest({ sounds: 'x' })).toEqual([])
    expect(parseSfxManifest('<!doctype html>')).toEqual([])
  })
})

describe('soundStart', () => {
  it('skips the silence a decoder puts first, keeping half a millisecond of the attack', () => {
    const samples = new Float32Array(4800)
    samples.fill(0.5, 1200)
    expect(soundStart(samples, 48_000)).toBeCloseTo(0.025 - 0.0005, 6)
    expect(soundStart(new Float32Array(100), 48_000)).toBe(0)
    samples[0] = 0.3
    expect(soundStart(samples, 48_000)).toBe(0)
  })

  it('finds the start of a quiet file too', () => {
    const quiet = new Float32Array(4800)
    quiet.fill(0.008, 2400)
    expect(soundStart(quiet, 48_000)).toBeCloseTo(0.05 - 0.0005, 6)
  })
})

/** Just enough of an AudioContext to see what the effects ask of it. */
function fakeContext() {
  const started: { name: number; offset: number; level: unknown }[] = []
  const node = () => ({ gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined })
  const context = {
    sampleRate: 48_000,
    currentTime: 10,
    destination: {},
    createGain: () => node(),
    createBuffer: (_channels: number, length: number, sampleRate: number) => {
      const data = new Float32Array(length)
      return { length, sampleRate, getChannelData: () => data }
    },
    createBufferSource: () => {
      const source = {
        buffer: null as { length: number } | null,
        level: null as unknown,
        connect(level: unknown) {
          source.level = level
          return level
        },
        start(_when: number, offset: number) {
          started.push({ name: source.buffer?.length ?? -1, offset, level: source.level })
        },
      }
      return source
    },
  }
  return { context: context as unknown as BaseAudioContext, started }
}

describe('Sfx', () => {
  it('starts a buffer made beforehand, at once, and nothing when muted', () => {
    const { context, started } = fakeContext()
    const sfx = new Sfx(context, true, false)
    sfx.grade(0)
    sfx.play('combo')
    expect(started).toHaveLength(2)
    expect(started[0]).toMatchObject({ name: synthesize('hit-perfect', 48_000).length, offset: 0 })
    expect(started[0].level).not.toBe(started[1].level)
    sfx.setEnabled(false)
    expect(sfx.isEnabled).toBe(false)
    sfx.grade(1)
    sfx.countdown(3)
    expect(started).toHaveLength(2)
    sfx.setEnabled(true)
    sfx.countdown(0)
    expect(started).toHaveLength(3)
    sfx.dispose()
    sfx.grade(2)
    expect(started).toHaveLength(3)
  })

  it('lets the boss groan at most every 300 ms', () => {
    const { context, started } = fakeContext()
    const clock = context as unknown as { currentTime: number }
    const sfx = new Sfx(context, true, false)
    sfx.play('boss-hurt')
    clock.currentTime += 0.1
    sfx.play('boss-hurt')
    sfx.play('hit-great')
    clock.currentTime += 0.25
    sfx.play('boss-hurt')
    expect(started.map((s) => s.name)).toEqual([synthesize('boss-hurt', 48_000).length, synthesize('hit-great', 48_000).length, synthesize('boss-hurt', 48_000).length])
  })
})
