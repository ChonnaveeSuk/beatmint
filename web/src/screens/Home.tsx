import { type ReactNode, useRef, useState } from 'react'
import { DIFFICULTIES, type Difficulty, type Level } from '../engine'
import { canVibrate } from '../game/haptics'
import { LANE_KEYS } from '../game/lanes'
import type { FallbackLevel } from '../fallback'
import type { Settings } from '../settings'
import { formatMs } from '../game/timing'
import { MAX_PROMPT_CHARS, PUBLIC_CREATE_OFF_TEXT } from '../songs'
import { type ForgeState, ForgeSteps, ForgeWait, LevelPreview } from './Forge'

/** One tap fills the prompt box; shown under it. */
const PROMPT_IDEAS = ['synthwave ขับรถกลางคืน เร็ว มันส์', 'หมอลำ EDM งานวัด', '8-bit สู้บอสด่านสุดท้าย', 'lo-fi ฝนตก อ่านหนังสือ']

export interface Track {
  title: string
  buffer: AudioBuffer
}

interface Props {
  track: Track | null
  level: Level | null
  difficulty: Difficulty
  busy: string
  /** Set while a level is being made from a prompt, and kept once it is ready. */
  forge?: ForgeState | null
  /** The song's samples, for the preview. */
  samples?: Float32Array
  error: string
  settings: Settings
  /** Offset currently in force (calibrated, or the browser's reported output latency). */
  offsetMs: number
  /** Set when the server can make a song from a prompt. */
  onPrompt?: (prompt: string) => void
  /** True when the server makes levels at the host screen only (PUBLIC_CREATE=0). */
  createClosed?: boolean
  /**
   * What is typed in the prompt box. Kept by the app, not here: this screen is mounted again
   * when the wallet code arrives a moment after the page, and must not lose the text.
   */
  draft: string
  onDraft: (text: string) => void
  /** True when songs from prompts are the server's test loop, not real AI music. */
  mockAi?: boolean
  onFile: (file: File) => void
  onDemo: () => void
  /** Straight into the built-in demo level, or the level that is already loaded. */
  onPlayNow: () => void
  /** Backup levels bundled with the build. */
  fallbacks: FallbackLevel[]
  onFallback: (level: FallbackLevel) => void
  onDifficulty: (difficulty: Difficulty) => void
  onStart: (auto: boolean) => void
  onCalibrate: () => void
  onSettings: (change: Partial<Settings>) => void
  /** Chain actions for the current level (mint), when a chain is configured. */
  chainSlot?: ReactNode
  /** True when levels can be minted and played for money: the hero says what that means. */
  onchain?: boolean
}

export function Home(props: Props) {
  const { track, level, difficulty, busy, error, settings } = props
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [vibrates] = useState(canVibrate)
  const prompt = props.draft
  const setPrompt = props.onDraft
  const beatmap = level?.beatmap
  const seconds = beatmap ? beatmap.durationMs / 1000 : 0

  const ready = !busy && !!track && !!level && level.beatmap.notes.length > 0

  return (
    <div className="home">
      <section className="hero" aria-labelledby="hero-line">
        <div className="hero-lanes" aria-hidden="true">
          {LANE_KEYS.map((key, lane) => (
            <i key={key} className={`lane-${lane}`} />
          ))}
        </div>
        <p className="hero-kicker">
          <span className="hero-blink">▶</span> INSERT PROMPT
        </p>
        <h2 id="hero-line" className="hero-line">
          พิมพ์เพลงที่อยากฟัง <b>AI แต่งให้</b> แล้วกลายเป็น<b>ด่านเกมกดจังหวะ</b>ที่เล่นได้ทันที
        </h2>
        {props.onchain && (
          <p className="hero-chain">
            <span className="nft-tag">NFT</span> ด่านที่ mint เป็นของคุณบน KUB Chain มีคนจ่ายเล่นเมื่อไร คุณได้ 70%
          </p>
        )}
        {props.onPrompt && (
          <form
            className="hero-prompt"
            onSubmit={(event) => {
              event.preventDefault()
              if (prompt.trim()) props.onPrompt?.(prompt)
            }}
          >
            <textarea
              aria-label="prompt"
              rows={2}
              maxLength={MAX_PROMPT_CHARS}
              placeholder="เช่น synthwave ขับรถกลางคืน เร็ว มันส์"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                // Enter sends; Shift+Enter is a new line.
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
              disabled={!!busy}
            />
            <button type="submit" className="btn btn-primary btn-hero" disabled={!!busy || !prompt.trim()}>
              สร้างด่าน
            </button>
            <div className="hero-ideas" aria-label="ตัวอย่าง prompt">
              {PROMPT_IDEAS.map((idea) => (
                <button key={idea} type="button" className="chip" onClick={() => setPrompt(idea)} disabled={!!busy}>
                  {idea}
                </button>
              ))}
            </div>
          </form>
        )}
        {props.createClosed && (
          <p className="hero-closed" role="status">
            {PUBLIC_CREATE_OFF_TEXT}
          </p>
        )}
        <div className="hero-quick">
          <button type="button" className="btn btn-now" onClick={props.onPlayNow} disabled={!!busy}>
            ▶ เล่นเลย
          </button>
          <span>{ready ? `เล่น “${track.title}” ที่โหลดไว้` : 'ด่านตัวอย่าง 30 วินาที ไม่ต้องรอ ไม่ต้องมี wallet'}</span>
        </div>
        {props.mockAi && props.onPrompt && <p className="hint">โหมดทดสอบ (MOCK_AI): เพลงเป็นเสียงสังเคราะห์ในเครื่อง ยังไม่ได้เรียก AI จริง</p>}
        {busy && props.forge && props.forge.stage !== 'ready' ? <ForgeWait forge={props.forge} debug={settings.debug} /> : busy && <p className="busy">{busy}</p>}
        {!busy && props.forge?.stage === 'ready' && level && <ForgeSteps stage="ready" />}
        {ready && beatmap && (
          <div className="hero-ready">
            <div>
              <p className="eyebrow">พร้อมเล่น</p>
              <p className="hero-ready-title">{track.title}</p>
              <p className="hero-ready-facts">
                {beatmap.notes.length} โน้ต · {beatmap.bpmX100 ? `${Math.round(beatmap.bpmX100 / 100)} BPM` : 'จังหวะอิสระ'} · {Math.round(seconds)} วินาที
              </p>
            </div>
            <button type="button" className="btn btn-primary btn-start" onClick={() => props.onStart(false)}>
              START
            </button>
          </div>
        )}
        {error && <p className="warn">{error}</p>}
      </section>

      <section className="panel">
        <h2>ใช้ไฟล์เพลงของคุณเอง</h2>
        <div
          className={`slot ${dragging ? 'slot-over' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            const file = event.dataTransfer.files[0]
            if (file) props.onFile(file)
          }}
        >
          <p>{track ? track.title : 'ลากไฟล์เพลงมาวาง (mp3, wav, m4a, ogg)'}</p>
          <div className="row">
            <button type="button" className="btn" onClick={() => input.current?.click()} disabled={!!busy}>
              เลือกไฟล์
            </button>
            <button type="button" className="btn btn-ghost" onClick={props.onDemo} disabled={!!busy}>
              ใช้เพลงตัวอย่าง
            </button>
          </div>
          <input
            ref={input}
            type="file"
            accept="audio/*"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) props.onFile(file)
              event.target.value = ''
            }}
          />
        </div>
        {props.fallbacks.length > 0 && (
          <div className="backup">
            <h3>ด่านสำรอง (เล่นได้แม้ไม่มีเน็ต)</h3>
            <div className="row">
              {props.fallbacks.map((entry) => (
                <button key={entry.audio} type="button" className="btn btn-small" onClick={() => props.onFallback(entry)} disabled={!!busy}>
                  {entry.title}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>ความยากและรายละเอียดด่าน</h2>
        <div className="segmented" role="radiogroup" aria-label="difficulty">
          {DIFFICULTIES.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={value === difficulty}
              className={value === difficulty ? 'on' : ''}
              onClick={() => props.onDifficulty(value)}
              disabled={!!busy}
            >
              {value.toUpperCase()}
            </button>
          ))}
        </div>
        {beatmap && (
          <dl className="stats">
            <div>
              <dt>BPM</dt>
              <dd>{beatmap.bpmX100 ? (beatmap.bpmX100 / 100).toFixed(1) : '—'}</dd>
            </div>
            <div>
              <dt>NOTES</dt>
              <dd>{beatmap.notes.length}</dd>
            </div>
            <div>
              <dt>NOTES/S</dt>
              <dd>{seconds ? (beatmap.notes.length / seconds).toFixed(1) : '—'}</dd>
            </div>
            <div>
              <dt>LENGTH</dt>
              <dd>
                {Math.floor(seconds / 60)}:{String(Math.floor(seconds % 60)).padStart(2, '0')}
              </dd>
            </div>
          </dl>
        )}
        {level && props.samples && level.beatmap.notes.length > 0 && <LevelPreview key={`preview-${level.hash}`} samples={props.samples} beatmap={level.beatmap} />}
        {level && <p className="hash">beatmap {level.hash.slice(0, 18)}…</p>}
        {level && level.beatmap.notes.length > 0 && props.chainSlot}
        {beatmap && beatmap.notes.length === 0 && <p className="warn">เพลงนี้ไม่พบจังหวะที่ชัดพอจะสร้างโน้ต ลองเพลงอื่น</p>}
      </section>

      <section className="panel start-panel">
        <div className="keys" aria-hidden="true">
          {LANE_KEYS.map((key, lane) => (
            <kbd key={key} className={`lane-${lane}`}>
              {key}
            </kbd>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-primary btn-start btn-start-again"
          onClick={() => props.onStart(false)}
          disabled={!level || level.beatmap.notes.length === 0 || !!busy}
        >
          START
        </button>
        {settings.debug && (
          <button type="button" className="btn btn-small btn-ghost" onClick={() => props.onStart(true)} disabled={!level || !!busy}>
            AUTO PLAY
          </button>
        )}
      </section>

      <section className="panel options">
        <h2>ตั้งค่า</h2>
        <div className="option">
          <span>
            Audio offset <b>{formatMs(props.offsetMs)}</b>
            {settings.calibrated ? '' : ' (อัตโนมัติ ยังไม่ได้ calibrate)'}
          </span>
          <button type="button" className="btn btn-small" onClick={props.onCalibrate}>
            CALIBRATE
          </button>
        </div>
        <label className="option">
          <span>
            ความเร็วโน้ต <b>{(settings.travelMs / 1000).toFixed(1)} วิ</b>
          </span>
          <input
            type="range"
            min={600}
            max={2000}
            step={100}
            value={settings.travelMs}
            onChange={(event) => props.onSettings({ travelMs: Number(event.target.value) })}
          />
        </label>
        <label className="option">
          <span>เสียง effect (เสียงตอนกดโดน, combo, นับถอยหลัง)</span>
          <input type="checkbox" checked={settings.sfx} onChange={(event) => props.onSettings({ sfx: event.target.checked })} />
        </label>
        <label className="option">
          <span>สั่นเบาๆ ตอนกดโดน{vibrates ? '' : ' (เครื่องนี้สั่นไม่ได้)'}</span>
          <input type="checkbox" data-testid="vibrate-setting" checked={settings.vibrate} onChange={(event) => props.onSettings({ vibrate: event.target.checked })} />
        </label>
        <label className="option">
          <span>เสียงพากย์หลังเล่นจบ</span>
          <input type="checkbox" checked={settings.voice} onChange={(event) => props.onSettings({ voice: event.target.checked })} />
        </label>
        <label className="option">
          <span>โหมด debug (แสดง timing error ของทุก hit)</span>
          <input type="checkbox" checked={settings.debug} onChange={(event) => props.onSettings({ debug: event.target.checked })} />
        </label>
        <label className="option">
          <span>นาฬิกาละเอียด (ทดลอง: เปิดเมื่อ clock step ใน debug เกิน 12 ms แล้ว calibrate ใหม่)</span>
          <input
            type="checkbox"
            checked={settings.preciseClock}
            onChange={(event) => props.onSettings({ preciseClock: event.target.checked })}
          />
        </label>
      </section>
    </div>
  )
}
