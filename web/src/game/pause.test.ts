import { describe, expect, it } from 'vitest'
import { SongClock } from './clock'
import { PauseGuard } from './pause'

function fakeHost() {
  const calls: string[] = []
  const state = { hidden: false }
  const guard = new PauseGuard({
    isHidden: () => state.hidden,
    suspendAudio: () => calls.push('suspend'),
    resumeAudio: () => calls.push('resume'),
    onChange: (paused) => calls.push(paused ? 'paused' : 'playing'),
  })
  return { guard, calls, state }
}

describe('PauseGuard', () => {
  it('suspends audio when the tab is hidden, once', () => {
    const { guard, calls, state } = fakeHost()
    state.hidden = true
    guard.visibilityChanged()
    guard.visibilityChanged()
    guard.pause()
    expect(calls).toEqual(['suspend', 'paused'])
    expect(guard.paused).toBe(true)
  })

  it('does not resume by itself when the tab becomes visible again', () => {
    const { guard, calls, state } = fakeHost()
    state.hidden = true
    guard.visibilityChanged()
    state.hidden = false
    guard.visibilityChanged()
    expect(guard.paused).toBe(true)
    expect(calls).toEqual(['suspend', 'paused'])
  })

  it('resumes only when paused and reports whether it did', () => {
    const { guard, calls } = fakeHost()
    expect(guard.resume()).toBe(false)
    guard.pause()
    expect(guard.resume()).toBe(true)
    expect(calls).toEqual(['suspend', 'paused', 'resume', 'playing'])
  })

  it('shows the pause when audio stops on its own, without suspending again', () => {
    const { guard, calls } = fakeHost()
    guard.audioStopped()
    expect(calls).toEqual(['paused'])
    expect(guard.resume()).toBe(true)
  })
})

describe('SongClock', () => {
  function fakeContext() {
    const source = { buffer: null as unknown, connect() {}, disconnect() {}, start() {}, stop() {} }
    const context = { currentTime: 10, destination: {}, createBufferSource: () => source }
    return context
  }

  it('is negative during the lead-in and follows the audio clock exactly', () => {
    const context = fakeContext()
    const clock = new SongClock(context as unknown as AudioContext)
    clock.start({} as AudioBuffer, 2500)
    expect(clock.nowMs()).toBeCloseTo(-2500, 6)
    context.currentTime = 12.5
    expect(clock.nowMs()).toBeCloseTo(0, 6)
    context.currentTime = 13.75
    expect(clock.nowMs()).toBeCloseTo(1250, 6)
  })

  it('stands still while the audio context is suspended, however much wall time passes', () => {
    const context = fakeContext()
    const clock = new SongClock(context as unknown as AudioContext)
    clock.start({} as AudioBuffer, 0)
    context.currentTime = 20
    const frozen = clock.nowMs()
    // A suspended context keeps reporting the same currentTime.
    expect(clock.nowMs()).toBe(frozen)
    context.currentTime = 20.5
    expect(clock.nowMs()).toBeCloseTo(frozen + 500, 6)
  })
})
