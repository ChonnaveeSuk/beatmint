import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { LiveJudge } from './engine-wasm/beatmint_engine'
import type { Beatmap, Summary } from './engine'

interface Case {
  name: string
  beatmap: Beatmap
  events: { tMs: number; lane: number }[]
  summary: Summary
}

// Recorded by the native engine (crates/engine/tests/replay_golden.rs). The WASM build that
// runs in the browser must reach the same scores, or the server would reject honest plays.
const cases = JSON.parse(
  readFileSync(new URL('../../crates/engine/tests/golden/replays.json', import.meta.url), 'utf8'),
) as Case[]

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('./engine-wasm/beatmint_engine_bg.wasm', import.meta.url)) })
})

function play(testCase: Case, frameMs: number | null): Summary {
  const judge = new LiveJudge(JSON.stringify(testCase.beatmap))
  let next = 0
  if (frameMs !== null) {
    // Like the game: a frame handles the presses that arrived since the last one, then advances.
    for (let now = -500; now < testCase.beatmap.durationMs + 1000; now += frameMs) {
      while (next < testCase.events.length && testCase.events[next].tMs <= now) {
        judge.press(testCase.events[next].tMs, testCase.events[next].lane)?.free()
        next++
      }
      judge.advance(now)
    }
  }
  for (; next < testCase.events.length; next++) {
    judge.press(testCase.events[next].tMs, testCase.events[next].lane)?.free()
  }
  judge.finish()
  const summary = JSON.parse(judge.summary()) as Summary
  judge.free()
  return summary
}

describe('WASM judge against native golden replays', () => {
  it('has cases to check', () => {
    expect(cases.length).toBeGreaterThanOrEqual(6)
  })

  for (const testCase of cases) {
    it(`${testCase.name}: presses only`, () => {
      expect(play(testCase, null)).toEqual(testCase.summary)
    })
    it(`${testCase.name}: with 60 fps frames at fractional times`, () => {
      expect(play(testCase, 16.6667)).toEqual(testCase.summary)
    })
    it(`${testCase.name}: with slow 7 fps frames`, () => {
      expect(play(testCase, 143.3)).toEqual(testCase.summary)
    })
  }
})
