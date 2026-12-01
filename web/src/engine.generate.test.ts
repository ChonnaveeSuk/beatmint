import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { mixToMono } from './audio'
import init, { beatmapHash, generateBeatmap } from './engine-wasm/beatmint_engine'
import type { Beatmap } from './engine'

const SR = 44100

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('./engine-wasm/beatmint_engine_bg.wasm', import.meta.url)) })
})

/** Kick on every beat, noise hat on every 8th, snare-ish noise on beats 2 and 4. */
function drumLoop(bpm: number, seconds: number): Float32Array {
  const pcm = new Float32Array(Math.floor(seconds * SR))
  let seed = 99
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2147483648 - 1
  }
  const burst = (at: number, length: number, sample: (t: number) => number) => {
    const start = Math.round(at * SR)
    for (let i = 0; i < length * SR && start + i < pcm.length; i++) pcm[start + i] += sample(i / SR)
  }
  const beat = 60 / bpm
  for (let eighth = 0; 0.5 + (eighth * beat) / 2 < seconds - 0.3; eighth++) {
    const at = 0.5 + (eighth * beat) / 2
    if (eighth % 2 === 0) {
      burst(at, 0.15, (t) => 0.9 * Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-t * 30)) * t) * Math.exp(-t * 22))
      if (eighth % 4 === 2) burst(at, 0.12, (t) => 0.4 * noise() * Math.exp(-t * 28))
    }
    let previous = 0
    burst(at, 0.03, (t) => {
      const n = noise()
      const high = n - previous
      previous = n
      return 0.2 * high * Math.exp(-t * 120)
    })
  }
  return pcm
}

const parse = (json: string) => JSON.parse(json) as Beatmap

describe('beatmap generation in WASM', () => {
  it('builds a 60 s song quickly enough to feel instant', () => {
    const pcm = drumLoop(128, 60)
    generateBeatmap(pcm.slice(0, SR * 6), SR, 1) // warm-up, so compile time is not counted
    const timings: number[] = []
    let json = ''
    for (let run = 0; run < 5; run++) {
      const started = performance.now()
      json = generateBeatmap(pcm, SR, 2)
      timings.push(performance.now() - started)
    }
    timings.sort((a, b) => a - b)
    console.log(`WASM beatmap for 60 s of audio: median ${timings[2].toFixed(0)} ms, worst ${timings[4].toFixed(0)} ms`)
    const beatmap = parse(json)
    expect(beatmap.bpmX100 / 100).toBeCloseTo(128, 0)
    expect(beatmap.notes.length).toBeGreaterThan(200)
    expect(timings[2]).toBeLessThan(1500)
  })

  it('gives the same chart for mono and for stereo with identical channels', () => {
    const mono = drumLoop(120, 20)
    const stereo = mixToMono([mono, Float32Array.from(mono)])
    expect(beatmapHash(generateBeatmap(stereo, SR, 1))).toBe(beatmapHash(generateBeatmap(mono, SR, 1)))
  })

  it('still finds the song when it is only in one stereo channel', () => {
    const mono = drumLoop(120, 20)
    const oneSided = mixToMono([mono, new Float32Array(mono.length)])
    const [full, half] = [parse(generateBeatmap(mono, SR, 1)), parse(generateBeatmap(oneSided, SR, 1))]
    expect(half.bpmX100).toBe(full.bpmX100)
    expect(Math.abs(half.notes.length - full.notes.length)).toBeLessThanOrEqual(full.notes.length * 0.05)
  })

  it('explains itself when stereo channels cancel out to silence', () => {
    const mono = drumLoop(120, 20)
    const cancelled = mixToMono([mono, mono.map((s) => -s)])
    expect(() => generateBeatmap(cancelled, SR, 1)).toThrow(/no clear beats were found/)
  })

  it('reports readable errors across the WASM boundary', () => {
    expect(() => generateBeatmap(new Float32Array(SR * 2), SR, 1)).toThrow(/2\.0 s long; at least 5 s is needed/)
    expect(() => generateBeatmap(new Float32Array(SR * 10), 3000, 1)).toThrow(/3000 Hz is not supported/)
    expect(() => generateBeatmap(drumLoop(120, 10), SR, 7)).toThrow(/difficulty must be 0, 1 or 2/)
    const bad = drumLoop(120, 10)
    bad[1000] = Number.NaN
    expect(() => generateBeatmap(bad, SR, 1)).toThrow(/invalid samples/)
  })
})

describe('mixToMono', () => {
  it('averages channels sample by sample', () => {
    const mixed = mixToMono([Float32Array.of(1, 0, -1), Float32Array.of(0, 0.5, -1)])
    expect([...mixed]).toEqual([0.5, 0.25, -1])
  })

  it('returns an empty buffer for no channels', () => {
    expect(mixToMono([]).length).toBe(0)
  })
})
