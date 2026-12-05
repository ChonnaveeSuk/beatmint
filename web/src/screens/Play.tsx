import { useEffect, useRef, useState } from 'react'
import { audioContext } from '../audio'
import { type Level, LiveJudge, type Summary } from '../engine'
import { OpeningMisses, formatAccuracy, shortAddress, songProgress } from '../game/hud'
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

/** What the side panel says about the level, when known. */
export interface LevelInfo {
  /** The prompt the song was made from. */
  prompt?: string
  creator?: string
  /** NFT id, once the level is minted. */
  levelId?: number
}

/** How long the "press when the note touches the line" hint stays up. */
const HINT_MS = 6000

interface Props {
  title: string
  info?: LevelInfo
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

export function Play({ title, info, buffer, level, settings, offsetMs, auto, onDone, onQuit }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const progress = useRef<HTMLElement>(null)
  // The side panels are written to directly, not through React state: they change many
  // times a second and must cost nothing in the frame that draws the notes.
  const hud = useRef<Record<'score' | 'combo' | 'accuracy' | 'perfect' | 'great' | 'good' | 'miss', HTMLElement | null>>({
    score: null,
    combo: null,
    accuracy: null,
    perfect: null,
    great: null,
    good: null,
    miss: null,
  })
  const [hint, setHint] = useState(false)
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
  const [frameTime, setFrameTime] = useState<DelayStats>(delayStats([]))
  const [inputDelay, setInputDelay] = useState<{ key: DelayStats; touch: DelayStats }>({ key: delayStats([]), touch: delayStats([]) })

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    let cleanup = () => {}

    const motion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const touch = window.matchMedia('(pointer: coarse)').matches
    let wide = false
    const onLayout = (geometry: { wide: boolean; fieldWidth: number }) => {
      wide = geometry.wide
      root.current?.classList.toggle('play-wide', geometry.wide)
      root.current?.style.setProperty('--field', `${geometry.fieldWidth}px`)
    }
    Stage.create(element, level.beatmap, settings.travelMs, { keyLabels: !touch, motion, touch, onLayout })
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
        // The visualiser listens to the song only; it is never part of what is heard or judged.
        const analyser = motion ? context.createAnalyser() : null
        if (analyser) {
          analyser.fftSize = 256
          analyser.smoothingTimeConstant = 0.82
        }
        const bins = analyser ? new Uint8Array(analyser.frequencyBinCount) : null
        const opening = new OpeningMisses()
        let hintTimer = 0
        const shown = { score: -1, combo: -1 }
        const panel = hud.current
        /** Rewrites accuracy and the four counts; called when a note is judged, not every frame. */
        const judgedChanged = () => {
          if (!wide) return
          const now = JSON.parse(judge.summary()) as Summary
          const total = now.perfect + now.great + now.good + now.miss
          if (panel.accuracy) panel.accuracy.textContent = formatAccuracy(now.accuracyBp, total)
          if (panel.perfect) panel.perfect.textContent = String(now.perfect)
          if (panel.great) panel.great.textContent = String(now.great)
          if (panel.good) panel.good.textContent = String(now.good)
          if (panel.miss) panel.miss.textContent = String(now.miss)
        }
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
          if (opening.hit()) {
            window.clearTimeout(hintTimer)
            setHint(false)
          }
          judgedChanged()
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

        // Development builds only: time spent in this callback per frame, for `just shots`.
        let frameCost: number[] | null = null
        // Debug panel: time between frames over the last second or so, to check for 60 fps
        // on the machine and screen the game will really run on.
        let lastFrameAt = 0
        const frameGaps: number[] = []
        stage.onFrame(() => {
          if (finished) return
          const perfNow = performance.now()
          if (settings.debug && !guard.paused) {
            if (lastFrameAt) frameGaps.push(perfNow - lastFrameAt)
            if (frameGaps.length >= 90) setFrameTime(delayStats(frameGaps.splice(0)))
          }
          lastFrameAt = guard.paused ? 0 : perfNow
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
          let missed = 0
          for (const note of judge.advance(now)) {
            stage.miss(note, now)
            missed++
          }
          if (missed) {
            sfx.grade(3)
            lastCombo = judge.combo
            judgedChanged()
            if (!auto && opening.miss(missed)) {
              setHint(true)
              hintTimer = window.setTimeout(() => setHint(false), HINT_MS)
            }
          }
          const digit = countdownDigit(now)
          if (digit !== lastDigit) {
            if (digit !== null && lastDigit !== 0) sfx.countdown(digit)
            lastDigit = digit
          }
          if (wide && analyser && bins) {
            analyser.getByteFrequencyData(bins)
            stage.setSpectrum(bins)
          }
          const score = judge.score
          const combo = judge.combo
          stage.render(now, score, combo)
          if (wide) {
            if (score !== shown.score && panel.score) panel.score.textContent = String((shown.score = score)).padStart(7, '0')
            if (combo !== shown.combo && panel.combo) {
              panel.combo.textContent = String((shown.combo = combo))
              // Restart the pop on every new combo value.
              if (motion && combo > 0) panel.combo.animate([{ transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 110, easing: 'ease-out' })
            }
          }
          if (progress.current) progress.current.style.transform = `scaleX(${songProgress(now, level.beatmap.durationMs).toFixed(4)})`
          frameCost?.push(performance.now() - perfNow)

          if (now > level.beatmap.durationMs + TAIL_MS) {
            finished = true
            judge.finish()
            const summary = JSON.parse(judge.summary()) as Summary
            callbacks.current.onDone({ summary, hits, inputLog, auto, debug: settings.debug })
          }
        })

        // Development builds only: lets the end-to-end test press keys in time with the song.
        const hooks = window as unknown as {
          __beatmintSongNow?: () => number
          __beatmintInput?: () => unknown
          __beatmintNotes?: () => unknown
          __beatmintFrameCost?: (start: boolean) => number[] | null
        }
        if (import.meta.env.DEV) {
          hooks.__beatmintSongNow = () => songNow(performance.now())
          hooks.__beatmintInput = () => ({ delays, log: inputLog })
          hooks.__beatmintNotes = () => notes
          // true starts collecting; false returns what was collected and stops.
          hooks.__beatmintFrameCost = (start) => {
            const collected = frameCost
            frameCost = start ? [] : null
            return collected
          }
        }

        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', onBlur)
        document.addEventListener('visibilitychange', onVisibility)
        context.addEventListener('statechange', onAudioState)
        element.addEventListener('pointerdown', onPointerDown)
        clock.start(buffer, LEAD_IN_MS, analyser ?? undefined)

        cleanup = () => {
          window.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('blur', onBlur)
          document.removeEventListener('visibilitychange', onVisibility)
          context.removeEventListener('statechange', onAudioState)
          element.removeEventListener('pointerdown', onPointerDown)
          clock.stop()
          delete hooks.__beatmintSongNow
          delete hooks.__beatmintInput
          delete hooks.__beatmintNotes
          delete hooks.__beatmintFrameCost
          window.clearTimeout(hintTimer)
          analyser?.disconnect()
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

  const beatmap = level.beatmap
  const seconds = Math.round(beatmap.durationMs / 1000)

  return (
    <div className="play" ref={root}>
      <div className="play-bar">
        <span className="play-title">{title}</span>
        <span className="play-meta">
          {beatmap.difficulty.toUpperCase()}
          {auto ? ' · AUTO' : ''}
          <span className="keys-only"> · ESC ออก</span>
        </span>
        <button type="button" className="play-quit" aria-label="ออกจากเกม" onClick={onQuit}>
          ✕
        </button>
      </div>
      <div className="play-progress" role="progressbar" aria-label="ความคืบหน้าของเพลง">
        <i ref={progress} />
      </div>
      <div className="play-stage" ref={host} />
      {/* Both panels exist only on wide screens (the stage decides; see .play-wide). */}
      <aside className="play-side play-side-left" aria-label="ข้อมูลด่าน">
        <p className="side-label">NOW PLAYING</p>
        <h2 className="side-title">{title}</h2>
        {info?.prompt && (
          <>
            <p className="side-label">PROMPT</p>
            <p className="side-prompt">“{info.prompt}”</p>
          </>
        )}
        <p className="side-label">CREATOR</p>
        <p className="side-creator">
          {info?.creator ? <span className="mono">{shortAddress(info.creator)}</span> : <span>ยังไม่ได้ mint</span>}
          {info?.levelId !== undefined && <span className="nft-tag">NFT #{info.levelId}</span>}
        </p>
        <dl className="side-facts">
          <div>
            <dt>LEVEL</dt>
            <dd>{beatmap.difficulty.toUpperCase()}</dd>
          </div>
          <div>
            <dt>BPM</dt>
            <dd>{beatmap.bpmX100 ? Math.round(beatmap.bpmX100 / 100) : '—'}</dd>
          </div>
          <div>
            <dt>NOTES</dt>
            <dd>{beatmap.notes.length}</dd>
          </div>
          <div>
            <dt>LENGTH</dt>
            <dd>
              {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            </dd>
          </div>
        </dl>
      </aside>
      <aside className="play-side play-side-right" aria-label="คะแนน">
        <p className="side-label">COMBO</p>
        <p className="side-combo" ref={(node) => void (hud.current.combo = node)}>
          0
        </p>
        <p className="side-label">SCORE</p>
        <p className="side-score" ref={(node) => void (hud.current.score = node)}>
          0000000
        </p>
        <p className="side-label">ACCURACY</p>
        <p className="side-accuracy" ref={(node) => void (hud.current.accuracy = node)}>
          --.-%
        </p>
        <dl className="side-grades">
          {(['perfect', 'great', 'good', 'miss'] as const).map((grade, index) => (
            <div key={grade} className={`grade-${index}`}>
              <dt>{GRADE_LABELS[index]}</dt>
              <dd ref={(node) => void (hud.current[grade] = node)}>0</dd>
            </div>
          ))}
        </dl>
      </aside>
      {hint && !paused && (
        <p className="play-hint" role="status">
          กดตอนโน้ตแตะเส้น
        </p>
      )}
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
            <dt>frame</dt>
            <dd className={frameTime.count && frameTime.medianMs > 18 ? 'debug-bad' : ''}>
              {frameTime.count ? `${(1000 / frameTime.medianMs).toFixed(0)} fps · ${frameTime.medianMs.toFixed(1)} ms (max ${frameTime.maxMs.toFixed(0)})` : 'measuring…'}
            </dd>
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
