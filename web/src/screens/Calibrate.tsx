import { audioTimeAt } from '../game/clock'
import { useEffect, useRef, useState } from 'react'
import { resumeAudio } from '../audio'
import { type Calibration, MIN_CALIBRATION_TAPS, calibrate, tapErrors } from '../game/timing'
import { type Settings, clampOffset } from '../settings'
import { formatMs } from '../game/timing'

const PERIOD_MS = 600
const COUNT_IN = 4
const MEASURED = 16
const TAP_KEYS = new Set(['Space', 'KeyD', 'KeyF', 'KeyJ', 'KeyK'])

type Phase = 'idle' | 'running' | 'done'

interface Run {
  context: AudioContext
  /** AudioContext time of the first measured beat, in seconds. */
  firstBeatAt: number
  taps: number[]
  /** Scheduled metronome clicks, so they can be silenced when the screen closes. */
  clicks: OscillatorNode[]
}

interface Props {
  settings: Settings
  onSave: (offsetMs: number) => void
  onBack: () => void
}

export function Calibrate({ settings, onSave, onBack }: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [beat, setBeat] = useState(-COUNT_IN)
  const [tapCount, setTapCount] = useState(0)
  const [result, setResult] = useState<Calibration | null>(null)
  const [manual, setManual] = useState(settings.offsetMs)
  const run = useRef<Run | null>(null)
  const pulse = useRef<HTMLDivElement>(null)

  const stopClicks = () => {
    for (const osc of run.current?.clicks ?? []) {
      try {
        osc.stop()
      } catch {
        // already finished
      }
      osc.disconnect()
    }
  }
  // Leaving mid-run must not leave the metronome ticking over the next screen.
  useEffect(() => stopClicks, [])

  const start = async () => {
    const context = await resumeAudio()
    stopClicks()
    const firstClickAt = context.currentTime + 0.6
    const clicks: OscillatorNode[] = []
    for (let i = 0; i < COUNT_IN + MEASURED; i++) {
      const at = firstClickAt + (i * PERIOD_MS) / 1000
      const osc = context.createOscillator()
      const gain = context.createGain()
      osc.frequency.value = i < COUNT_IN ? 1320 : 880
      gain.gain.setValueAtTime(0.5, at)
      gain.gain.exponentialRampToValueAtTime(0.001, at + 0.06)
      osc.connect(gain).connect(context.destination)
      osc.start(at)
      osc.stop(at + 0.08)
      clicks.push(osc)
    }
    run.current = { context, firstBeatAt: firstClickAt + (COUNT_IN * PERIOD_MS) / 1000, taps: [], clicks }
    setTapCount(0)
    setResult(null)
    setBeat(-COUNT_IN)
    setPhase('running')
  }

  const tap = (perfMs: number) => {
    const current = run.current
    if (!current || phase !== 'running') return
    // Same clock the game judges with, so the offset carries over.
    const at = audioTimeAt(current.context, perfMs, settings.preciseClock)
    current.taps.push((at - current.firstBeatAt) * 1000)
    setTapCount(current.taps.length)
  }
  const tapRef = useRef(tap)
  useEffect(() => {
    tapRef.current = tap
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!TAP_KEYS.has(event.code) || event.repeat) return
      event.preventDefault()
      tapRef.current(event.timeStamp)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Drives the visual pulse and detects the end, reading only the audio clock.
  useEffect(() => {
    if (phase !== 'running') return
    let frame = 0
    const tick = () => {
      const current = run.current
      if (!current) return
      const sinceFirst = (current.context.currentTime - current.firstBeatAt) * 1000
      const index = Math.floor(sinceFirst / PERIOD_MS)
      const within = sinceFirst - index * PERIOD_MS
      setBeat(index)
      if (pulse.current) {
        const glow = Math.max(0, 1 - within / 220)
        pulse.current.style.transform = `scale(${1 + glow * 0.18})`
        pulse.current.style.opacity = String(0.45 + glow * 0.55)
      }
      if (sinceFirst > MEASURED * PERIOD_MS) {
        const errors = tapErrors(current.taps, 0, PERIOD_MS, MEASURED)
        const outcome = calibrate(errors)
        setResult(outcome)
        if (outcome) setManual(clampOffset(outcome.offsetMs))
        setPhase('done')
        return
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [phase])

  const counting = beat < 0
  return (
    <section className="panel calibrate">
      <h2>CALIBRATE</h2>
      <p className="lead">
        เครื่องและหูฟังแต่ละชุดมีเสียงดีเลย์ไม่เท่ากัน กดปุ่ม <kbd>Space</kbd> (หรือ D F J K) ให้ตรงกับเสียงติ๊ก 16 ครั้ง
        เกมจะคำนวณค่า offset แล้วใช้ตอนตัดสินโน้ต
      </p>

      <button type="button" className="tap-pad" onPointerDown={(event) => tap(event.timeStamp)} disabled={phase !== 'running'} aria-label="tap">
        <div className="tap-pulse" ref={pulse} />
        <span>
          {phase === 'idle' && 'กด START'}
          {phase === 'running' && (counting ? `ฟังก่อน ${-beat}` : `${Math.min(beat + 1, MEASURED)} / ${MEASURED}`)}
          {phase === 'done' && 'จบ'}
        </span>
      </button>
      <p className="tap-count">แตะแล้ว {tapCount} ครั้ง</p>

      {phase === 'done' && !result && (
        <p className="warn">จับจังหวะได้ไม่ถึง {MIN_CALIBRATION_TAPS} ครั้ง ลองใหม่โดยกดตามเสียงติ๊กทุกครั้ง</p>
      )}
      {result && (
        <div className="calibrate-result">
          <strong>{formatMs(result.offsetMs)}</strong>
          <span>
            จาก {result.taps} ครั้ง · แกว่ง ±{result.spreadMs.toFixed(0)} ms
            {result.spreadMs > 40 ? ' (แกว่งมาก ลองอีกรอบจะแม่นขึ้น)' : ''}
          </span>
        </div>
      )}

      <div className="row">
        <button type="button" className="btn" onClick={start} disabled={phase === 'running'}>
          {phase === 'idle' ? 'START' : 'ลองใหม่'}
        </button>
        <div className="stepper" aria-label="manual offset">
          <button type="button" onClick={() => setManual((v) => clampOffset(v - 5))}>
            −5
          </button>
          <output>{formatMs(manual)}</output>
          <button type="button" onClick={() => setManual((v) => clampOffset(v + 5))}>
            +5
          </button>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => onSave(manual)} disabled={phase === 'running'}>
          บันทึก
        </button>
        <button type="button" className="btn btn-ghost" onClick={onBack}>
          กลับ
        </button>
      </div>
      <p className="hint">ค่าที่ใช้อยู่ตอนนี้: {settings.calibrated ? formatMs(settings.offsetMs) : 'อัตโนมัติจากเบราว์เซอร์'} · ค่าบวกหมายถึงคุณได้ยินเสียงช้ากว่านาฬิกาของเกม</p>
    </section>
  )
}
