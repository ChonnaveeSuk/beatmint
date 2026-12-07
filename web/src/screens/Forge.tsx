import { useEffect, useRef, useState } from 'react'
import type { Beatmap } from '../engine'
import { LANE_COLORS } from '../game/lanes'
import { FORGE_STEPS, type ForgeStage, TYPING_TICK_MS, USUAL_WAIT_SECONDS, notesRevealed, stepStates, typingStep, waveformPeaks } from '../preview'

export interface ForgeState {
  stage: ForgeStage
  title?: string
  bpm?: number
  musicPrompt?: string
  /** True when the server made the brief without the language model. */
  fallback?: boolean
  /** When the current stage began, on the performance clock. */
  since: number
}

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** The four steps of making a level, each lit as the server or the browser really reaches it. */
export function ForgeSteps({ stage }: { stage: ForgeStage }) {
  const states = stepStates(stage)
  return (
    <ol className="forge-steps" aria-label="ขั้นตอนสร้างด่าน">
      {FORGE_STEPS.map((step, index) => (
        <li key={step.stage} className={`forge-${states[index]}`} aria-current={states[index] === 'active' ? 'step' : undefined}>
          <span className="forge-dot">{states[index] === 'done' ? '✓' : index + 1}</span>
          {step.label}
        </li>
      ))}
    </ol>
  )
}

/** Types `text` out quickly, a long one faster, so it is all there to read for most of a ten-second wait; all at once when motion is reduced. */
function Typed({ text }: { text: string }) {
  const [shown, setShown] = useState(() => (reducedMotion() ? text.length : 0))
  useEffect(() => {
    if (reducedMotion()) return
    const step = typingStep(text.length)
    const timer = setInterval(() => setShown((count) => (count >= text.length ? count : count + step)), TYPING_TICK_MS)
    return () => clearInterval(timer)
  }, [text])
  const done = shown >= text.length
  return (
    <span aria-label={text}>
      <span aria-hidden="true">{text.slice(0, shown)}</span>
      {!done && <span className="forge-caret" aria-hidden="true" />}
    </span>
  )
}

/** What is shown while the server works on a song: where it is, for how long, and what it asked for. */
export function ForgeWait({ forge, debug }: { forge: ForgeState; debug?: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const tick = () => setSeconds(Math.floor((performance.now() - forge.since) / 1000))
    tick()
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [forge.since])

  const composing = forge.stage === 'composing'
  return (
    <div className="forge" data-stage={forge.stage} role="status">
      <ForgeSteps stage={forge.stage} />
      <div className="forge-desk">
        <div className={`forge-deck ${composing ? 'spinning' : ''}`} aria-hidden="true">
          <div className="forge-record" />
          <div className="forge-arm" />
          <div className="forge-eq">
            {LANE_COLORS.map((color, index) => (
              <i key={color} style={{ background: `#${color.toString(16).padStart(6, '0')}`, animationDelay: `${index * -0.23}s` }} />
            ))}
          </div>
        </div>
        <div className="forge-text">
          {forge.stage === 'planning' && <p className="forge-line">AI กำลังอ่าน prompt แล้วคิดชื่อเพลง แนว และความเร็ว…</p>}
          {composing && (
            <p className="forge-line">
              กำลังแต่ง <b>“{forge.title}”</b>
              {forge.bpm ? ` · ${forge.bpm} BPM` : ''}
            </p>
          )}
          {forge.stage === 'analysing' && <p className="forge-line">ได้เพลงแล้ว engine กำลังฟังหาจังหวะและวางโน้ต…</p>}
          {/* The brief stays up while the engine listens: the song itself arrives in seconds. */}
          {(composing || forge.stage === 'analysing') && (
            <>
              {forge.musicPrompt && (
                <p className="forge-prompt">
                  <span className="eyebrow">สิ่งที่ AI สั่งนักแต่งเพลง</span>
                  <Typed text={forge.musicPrompt} />
                </p>
              )}
              {debug && forge.fallback && (
                <p className="hint" data-testid="forge-fallback">
                  debug: โหมดสำรอง · เรียก Claude ไม่ได้ ใช้ตัวแปลง prompt ในตัว server แทน
                </p>
              )}
            </>
          )}
          <p className="forge-clock">
            {seconds} วินาที
            {forge.stage !== 'analysing' && <span className="forge-usual"> · ปกติราว {USUAL_WAIT_SECONDS} วินาที</span>}
          </p>
        </div>
      </div>
    </div>
  )
}

interface PreviewProps {
  samples: Float32Array
  beatmap: Beatmap
}

const REVEAL_MS = 2600

/**
 * The finished level at a glance: the song's waveform with the notes the engine placed on
 * it. A sweep runs across once, bringing the notes in from first to last.
 */
export function LevelPreview({ samples, beatmap }: PreviewProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [revealed, setRevealed] = useState(0)

  useEffect(() => {
    const element = canvas.current
    const context = element?.getContext('2d')
    if (!element || !context) return
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const width = element.clientWidth
    const height = element.clientHeight
    element.width = Math.round(width * ratio)
    element.height = Math.round(height * ratio)
    context.scale(ratio, ratio)

    const peaks = waveformPeaks(samples, Math.max(1, Math.floor(width / 2)))
    const laneHeight = 9
    const wave = height - laneHeight * 4 - 10
    const colors = LANE_COLORS.map((color) => `#${color.toString(16).padStart(6, '0')}`)
    const { notes, durationMs } = beatmap

    const draw = (progress: number) => {
      context.clearRect(0, 0, width, height)
      const sweep = progress * width
      for (let bucket = 0; bucket * 2 < peaks.length; bucket++) {
        const x = bucket * 2
        const top = (wave / 2) * (1 - peaks[bucket * 2 + 1])
        const bottom = (wave / 2) * (1 - peaks[bucket * 2])
        context.fillStyle = x <= sweep ? '#b9b0e6' : '#3c3470'
        context.fillRect(x, top, 1.4, Math.max(1, bottom - top))
      }
      const count = notesRevealed(notes, durationMs, progress)
      for (let i = 0; i < count; i++) {
        const note = notes[i]
        context.fillStyle = colors[note.lane]
        context.fillRect((note.tMs / durationMs) * width - 1, wave + 8 + note.lane * laneHeight, 3, laneHeight - 2)
      }
      if (progress < 1) {
        context.fillStyle = '#ffffff'
        context.fillRect(sweep, 0, 2, height)
      }
      return count
    }

    if (reducedMotion()) {
      setRevealed(draw(1))
      return
    }
    let frame = 0
    const started = performance.now()
    const tick = () => {
      const progress = Math.min(1, (performance.now() - started) / REVEAL_MS)
      setRevealed(draw(progress))
      if (progress < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [samples, beatmap])

  return (
    <figure className="preview">
      <canvas ref={canvas} role="img" aria-label={`waveform ของเพลงพร้อมโน้ต ${beatmap.notes.length} ตัว`} />
      <figcaption data-testid="preview-count" data-total={beatmap.notes.length}>
        engine วางโน้ต <b>{revealed}</b> / {beatmap.notes.length}
      </figcaption>
    </figure>
  )
}
