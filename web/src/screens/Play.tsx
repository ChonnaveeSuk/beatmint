import { useEffect, useRef, useState } from 'react'
import { audioContext } from '../audio'
import { type Level, LiveJudge, type Summary } from '../engine'
import { PauseGuard } from '../game/pause'
import { SongClock } from '../game/clock'
import { GRADE_LABELS, LANE_KEYS } from '../game/lanes'
import { Sfx, comboMilestone, countdownDigit } from '../game/sfx'
import { Stage } from '../game/stage'
import { ClockStepMeter, type ClockStepStats, type DelayStats, delayStats, formatMs, timingStats } from '../game/timing'
import type { Settings } from '../settings'

const KEY_LANES: Record<string, number> = { KeyD: 0, KeyF: 1, KeyJ: 2, KeyK: 3 }
const LEAD_IN_MS = 2500
const TAIL_MS = 700

export interface HitRecord {
  lane: number
  grade: number
  deltaMs: number
}

export interface PlayResult {
  summary: Summary
  hits: HitRecord[]
  /** Every key press with its judged timestamp; the server replays this to verify the score. */
  inputLog: { tMs: number; lane: number }[]
  /** Set by the game itself from how the run was started; such runs are never sent for signing. */
  auto: boolean
  debug: boolean
}

interface Props {
  title: string
  buffer: AudioBuffer
  level: Level
  settings: Settings
  /** Offset to apply, already resolved from calibration or the reported output latency. */
  offsetMs: number
  /** Plays every note perfectly; for checking the pipeline and for attract mode. */
  auto: boolean
  onDone: (result: PlayResult) => void
  onQuit: () => void
}

export function Play({ title, buffer, level, settings, offsetMs, auto, onDone, onQuit }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onDone, onQuit })
  useEffect(() => {
    callbacks.current = { onDone, onQuit }
  })
  const [recent, setRecent] = useState<HitRecord[]>([])
  const [allDeltas, setAllDeltas] = useState<number[]>([])
  const [renderer, setRenderer] = useState('')
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [clockStep, setClockStep] = useState<ClockStepStats>({ windows: 0, minMs: 0, medianMs: 0, maxMs: 0 })
  const [strays, setStrays] = useState(0)
  const [inputDelay, setInputDelay] = useState<{ key: DelayStats; touch: DelayStats }>({ key: delayStats([]), touch: delayStats([]) })

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    let cleanup = () => {}

    const motion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    Stage.create(element, level.beatmap, settings.travelMs, !window.matchMedia('(pointer: coarse)').matches, motion)
      .then((stage) => {
        if (disposed) {
          stage.destroy()
          return
        }
        setRenderer(stage.rendererName)
        const notes = level.beatmap.notes
        const judge = new LiveJudge(level.json)
        const context = audioContext()
        const clock = new SongClock(context, settings.preciseClock)
        const sfx = new Sfx(context, settings.sfx)
        let lastCombo = 0
        let lastDigit: number | null = null
        /** After anything that can change the combo: fanfare when it crosses 50, 100, ... */
        const comboChanged = (now: number) => {
          const mark = comboMilestone(lastCombo, judge.combo)
          lastCombo = judge.combo
          if (!mark) return
          stage.celebrate(mark, now)
          sfx.combo(mark)
        }
        const hits: HitRecord[] = []
        const inputLog: PlayResult['inputLog'] = []
        let autoNext = 0
        // How long each input waited between happening and reaching this code. With the
        // default clock a press is judged when it gets here, so this wait reads as lateness;
        // the precise clock judges it at the moment it happened instead.
        const delays = { key: [] as number[], touch: [] as number[] }
        const arrived = (kind: 'key' | 'touch', event: Event) => {
          delays[kind].push(performance.now() - event.timeStamp)
          if (settings.debug) setInputDelay({ key: delayStats(delays.key), touch: delayStats(delays.touch) })
        }
        let finished = false

        /** `perfMs`: when it happened on the performance clock (an event's timeStamp). */
        const songNow = (perfMs: number) => clock.nowMs(perfMs) - offsetMs

        const guard = new PauseGuard({
          isHidden: () => document.hidden,
          suspendAudio: () => void context.suspend(),
          resumeAudio: () => void context.resume(),
          onChange: (isPaused) => {
            meter.interrupt()
            setPaused(isPaused)
          },
        })
        const onVisibility = () => guard.visibilityChanged()
        const onBlur = () => guard.pause()
        const onAudioState = () => {
          if (context.state !== 'running' && !finished) guard.audioStopped()
        }

        // How coarse the audio clock is on this device; shown in the debug panel.
        const meter = new ClockStepMeter()
        let frames = 0

        const press = (lane: number, tMs: number) => {
          inputLog.push({ tMs, lane })
          stage.press(lane, tMs)
          const hit = judge.press(tMs, lane)
          if (!hit) {
            // A stray tap: nothing is spent, a few points come off.
            if (settings.debug) setStrays(judge.strays)
            return
          }
          const record = { lane, grade: hit.grade, deltaMs: hit.deltaMs }
          const note = hit.note
          hit.free()
          stage.hit(note, record.grade, tMs)
          sfx.grade(record.grade)
          comboChanged(tMs)
          hits.push(record)
          if (settings.debug) {
            setRecent(hits.slice(-10).reverse())
            setAllDeltas(hits.map((h) => h.deltaMs))
          }
        }

        const onKeyDown = (event: KeyboardEvent) => {
          if (event.code === 'Escape') {
            callbacks.current.onQuit()
            return
          }
          if (event.repeat || finished) return
          // The key that un-pauses must not also count as a press.
          if (guard.resume()) {
            event.preventDefault()
            return
          }
          const lane = KEY_LANES[event.code]
          // Leave browser shortcuts such as Ctrl+D alone.
          if (lane === undefined || event.ctrlKey || event.metaKey || event.altKey) return
          event.preventDefault()
          arrived('key', event)
          press(lane, Math.round(songNow(event.timeStamp)))
        }
        // Every finger is its own pointer, so chords and rolls across lanes all register.
        const onPointerDown = (event: PointerEvent) => {
          event.preventDefault()
          if (finished || guard.resume()) return
          const x = event.clientX - element.getBoundingClientRect().left
          const lane = event.pointerType === 'touch' ? stage.laneNear(x) : stage.laneAt(x)
          if (lane === undefined) return
          arrived('touch', event)
          press(lane, Math.round(songNow(event.timeStamp)))
        }
        // Keep the browser's own touch gestures (scroll, pinch, double-tap zoom, long-press
        // menu) from firing in the middle of a song.
        const block = (event: Event) => event.preventDefault()
        const blocked = ['touchstart', 'touchmove', 'touchend', 'gesturestart', 'contextmenu', 'dblclick'] as const
        for (const type of blocked) element.addEventListener(type, block, { passive: false })
        document.documentElement.classList.add('playing')

        stage.onFrame(() => {
          if (finished) return
          const perfNow = performance.now()
          if (settings.debug && !guard.paused) {
            meter.sample(context.currentTime * 1000)
            if (++frames % 60 === 0) setClockStep(meter.stats())
          }
          const now = songNow(perfNow)
          if (auto) {
            while (autoNext < notes.length && notes[autoNext].tMs <= now) {
              press(notes[autoNext].lane, notes[autoNext].tMs)
              autoNext++
            }
          }
          let missed = false
          for (const note of judge.advance(now)) {
            stage.miss(note, now)
            missed = true
          }
          if (missed) {
            sfx.grade(3)
            lastCombo = judge.combo
          }
          const digit = countdownDigit(now)
          if (digit !== lastDigit) {
            if (digit !== null && lastDigit !== 0) sfx.countdown(digit)
            lastDigit = digit
          }
          stage.render(now, judge.score, judge.combo)

          if (now > level.beatmap.durationMs + TAIL_MS) {
            finished = true
            judge.finish()
            const summary = JSON.parse(judge.summary()) as Summary
            callbacks.current.onDone({ summary, hits, inputLog, auto, debug: settings.debug })
          }
        })

        // Development builds only: lets the end-to-end test press keys in time with the song.
        const hooks = window as unknown as { __beatmintSongNow?: () => number; __beatmintInput?: () => unknown }
        if (import.meta.env.DEV) {
          hooks.__beatmintSongNow = () => songNow(performance.now())
          hooks.__beatmintInput = () => ({ delays, log: inputLog })
        }

        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', onBlur)
        document.addEventListener('visibilitychange', onVisibility)
        context.addEventListener('statechange', onAudioState)
        element.addEventListener('pointerdown', onPointerDown)
        clock.start(buffer, LEAD_IN_MS)

        cleanup = () => {
          window.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('blur', onBlur)
          document.removeEventListener('visibilitychange', onVisibility)
          context.removeEventListener('statechange', onAudioState)
          element.removeEventListener('pointerdown', onPointerDown)
          clock.stop()
          delete hooks.__beatmintSongNow
          delete hooks.__beatmintInput
          for (const type of blocked) element.removeEventListener(type, block)
          document.documentElement.classList.remove('playing')
          // Never leave the shared context suspended for the next screen.
          if (guard.paused) void context.resume()
          stage.destroy()
          sfx.dispose()
          judge.free()
        }
        if (disposed) cleanup()
      })
      .catch((reason: unknown) => setError(String(reason)))

    return () => {
      disposed = true
      cleanup()
    }
  }, [buffer, level, settings.travelMs, offsetMs, settings.debug, settings.preciseClock, settings.sfx, auto])

  const stats = timingStats(allDeltas)

  return (
    <div className="play">
      <div className="play-bar">
        <span className="play-title">{title}</span>
        <span className="play-meta">
          {level.beatmap.difficulty.toUpperCase()}
          {auto ? ' · AUTO' : ''}
          <span className="keys-only"> · ESC ออก</span>
        </span>
        <button type="button" className="play-quit" aria-label="ออกจากเกม" onClick={onQuit}>
          ✕
        </button>
      </div>
      <div className="play-stage" ref={host} />
      {paused && (
        <div className="paused" role="status">
          <strong>PAUSED</strong>
          <span>แตะจอหรือกดปุ่มใดก็ได้เพื่อเล่นต่อ</span>
        </div>
      )}
      {error && <p className="play-error">เปิดตัวเกมไม่สำเร็จ: {error}</p>}
      {settings.debug && (
        <aside className="debug" aria-label="timing debug">
          <h3>TIMING DEBUG</h3>
          <dl>
            <dt>renderer</dt>
            <dd>{renderer || '…'}</dd>
            <dt>offset</dt>
            <dd>
              {offsetMs} ms{settings.calibrated ? '' : ' (auto)'}
            </dd>
            <dt>clock</dt>
            <dd>{settings.preciseClock ? 'precise (flag on)' : 'currentTime'}</dd>
            <dt>clock step</dt>
            <dd className={clockStep.medianMs > 12 ? 'debug-bad' : ''}>
              {clockStep.windows === 0
                ? 'measuring…'
                : `${clockStep.minMs.toFixed(1)} / ${clockStep.medianMs.toFixed(1)} / ${clockStep.maxMs.toFixed(1)} ms`}
            </dd>
            <dt />
            <dd className="debug-note">min / median / max</dd>
            <dt>input delay</dt>
            <dd>
              key {inputDelay.key.count ? `${inputDelay.key.medianMs.toFixed(1)} (max ${inputDelay.key.maxMs.toFixed(0)})` : '—'} · touch{' '}
              {inputDelay.touch.count ? `${inputDelay.touch.medianMs.toFixed(1)} (max ${inputDelay.touch.maxMs.toFixed(0)})` : '—'} ms
            </dd>
            <dt>stray taps</dt>
            <dd>{strays}</dd>
            <dt>hits</dt>
            <dd>{stats.count}</dd>
            <dt>mean</dt>
            <dd>{formatMs(stats.meanMs)}</dd>
            <dt>spread</dt>
            <dd>±{stats.spreadMs.toFixed(1)} ms</dd>
            <dt>early / late</dt>
            <dd>
              {stats.early} / {stats.late}
            </dd>
          </dl>
          <ol>
            {recent.map((hit, index) => (
              <li key={`${stats.count - index}`} className={`grade-${hit.grade}`}>
                <span className="debug-key">{LANE_KEYS[hit.lane]}</span>
                <span className="debug-ms">{formatMs(hit.deltaMs)}</span>
                <span className="debug-grade">{GRADE_LABELS[hit.grade]}</span>
                <span className="debug-meter">
                  <i style={{ left: `${50 + (hit.deltaMs / 135) * 50}%` }} />
                </span>
              </li>
            ))}
          </ol>
          <p className="debug-hint">ลบ = กดเร็วไป · บวก = กดช้าไป</p>
        </aside>
      )}
    </div>
  )
}
