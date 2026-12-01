import { useEffect, useRef, useState } from 'react'
import { audioContext } from '../audio'
import { type Level, LiveJudge, type Summary } from '../engine'
import { SongClock } from '../game/clock'
import { GRADE_LABELS, LANE_KEYS, Stage } from '../game/stage'
import { formatMs, timingStats } from '../game/timing'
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
}

interface Props {
  title: string
  buffer: AudioBuffer
  level: Level
  settings: Settings
  /** Plays every note perfectly; for checking the pipeline and for attract mode. */
  auto: boolean
  onDone: (result: PlayResult) => void
  onQuit: () => void
}

export function Play({ title, buffer, level, settings, auto, onDone, onQuit }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onDone, onQuit })
  useEffect(() => {
    callbacks.current = { onDone, onQuit }
  })
  const [recent, setRecent] = useState<HitRecord[]>([])
  const [allDeltas, setAllDeltas] = useState<number[]>([])
  const [renderer, setRenderer] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    let cleanup = () => {}

    Stage.create(element, level.beatmap, settings.travelMs)
      .then((stage) => {
        if (disposed) {
          stage.destroy()
          return
        }
        setRenderer(stage.rendererName)
        const notes = level.beatmap.notes
        const judge = new LiveJudge(level.json)
        const clock = new SongClock(audioContext())
        const hits: HitRecord[] = []
        const inputLog: PlayResult['inputLog'] = []
        let autoNext = 0
        let finished = false

        const songNow = () => clock.nowMs() - settings.offsetMs

        const press = (lane: number, tMs: number) => {
          inputLog.push({ tMs, lane })
          stage.press(lane, tMs)
          const hit = judge.press(tMs, lane)
          if (!hit) return
          const record = { lane, grade: hit.grade, deltaMs: hit.deltaMs }
          stage.hit(hit.note, hit.grade, tMs)
          hit.free()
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
          const lane = KEY_LANES[event.code]
          if (lane === undefined || event.repeat || finished) return
          event.preventDefault()
          press(lane, Math.round(songNow()))
        }
        const onPointerDown = (event: PointerEvent) => {
          const lane = stage.laneAt(event.clientX - element.getBoundingClientRect().left)
          if (lane !== undefined && !finished) press(lane, Math.round(songNow()))
        }

        stage.onFrame(() => {
          if (finished) return
          const now = songNow()
          if (auto) {
            while (autoNext < notes.length && notes[autoNext].tMs <= now) {
              press(notes[autoNext].lane, notes[autoNext].tMs)
              autoNext++
            }
          }
          for (const note of judge.advance(now)) stage.miss(note, now)
          stage.render(now, judge.score, judge.combo)

          if (now > level.beatmap.durationMs + TAIL_MS) {
            finished = true
            judge.finish()
            const summary = JSON.parse(judge.summary()) as Summary
            callbacks.current.onDone({ summary, hits, inputLog })
          }
        })

        window.addEventListener('keydown', onKeyDown)
        element.addEventListener('pointerdown', onPointerDown)
        clock.start(buffer, LEAD_IN_MS)

        cleanup = () => {
          window.removeEventListener('keydown', onKeyDown)
          element.removeEventListener('pointerdown', onPointerDown)
          clock.stop()
          stage.destroy()
          judge.free()
        }
        if (disposed) cleanup()
      })
      .catch((reason: unknown) => setError(String(reason)))

    return () => {
      disposed = true
      cleanup()
    }
  }, [buffer, level, settings.travelMs, settings.offsetMs, settings.debug, auto])

  const stats = timingStats(allDeltas)

  return (
    <div className="play">
      <div className="play-bar">
        <span className="play-title">{title}</span>
        <span className="play-meta">
          {level.beatmap.difficulty.toUpperCase()}
          {auto ? ' · AUTO' : ''} · ESC ออก
        </span>
      </div>
      <div className="play-stage" ref={host} />
      {error && <p className="play-error">เปิดตัวเกมไม่สำเร็จ: {error}</p>}
      {settings.debug && (
        <aside className="debug" aria-label="timing debug">
          <h3>TIMING DEBUG</h3>
          <dl>
            <dt>renderer</dt>
            <dd>{renderer || '…'}</dd>
            <dt>offset</dt>
            <dd>{settings.offsetMs} ms</dd>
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
