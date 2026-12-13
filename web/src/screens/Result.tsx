import { type ReactNode, useEffect, useRef, useState } from 'react'
import { BossSprite } from '../BossSprite'
import { formatHp } from '../boss'
import { downloadCard } from '../card'
import { timingStats } from '../game/timing'
import { clampOffset } from '../settings'
import { formatMs } from '../game/timing'
import { submitBlocker } from '../submission'
import type { Commentary } from '../songs'
import { VOICE_BUDGET_MS, type Voice, speak } from '../voice'
import type { PlayResult } from './Play'

interface Props {
  title: string
  result: PlayResult
  /** Offset that was in force during this play. */
  offsetMs: number
  onApplyOffset: (offsetMs: number) => void
  onRetry: () => void
  onHome: () => void
  /** Shown instead of the retry buttons after a paid play (score submission). */
  chainSlot?: ReactNode
  /** The announcer's line about this run, when there is one, and when it was asked for. */
  commentary?: { line: Commentary; askedAt: number } | null
  /** False when the player has muted the announcer's voice. */
  /** Debug mode: says when the line is a built-in one. */
  debug?: boolean
  voiceOn: boolean
  onVoice: (on: boolean) => void
  /** Where this level can be played by others; goes on the result card as a QR code. */
  levelUrl?: string
}

const BIN_MS = 15
const BINS = 18 // covers −135..+135 ms

export function Result({ title, result, offsetMs, onApplyOffset, onRetry, onHome, chainSlot, commentary, debug, voiceOn, onVoice, levelUrl }: Props) {
  const [cardError, setCardError] = useState('')
  // The voice follows the text when it is ready in time; the screen never waits for it.
  const audioUrl = commentary?.line.audioUrl ?? null
  const askedAt = commentary?.askedAt ?? 0
  // The boss has the first word; the announcer waits for it to finish.
  const bossVoiceUrl = result.boss?.voiceUrl
  const bossVoice = useRef<Voice | null>(null)
  useEffect(() => {
    if (!bossVoiceUrl || !voiceOn) return
    const voice = speak(bossVoiceUrl, VOICE_BUDGET_MS)
    bossVoice.current = voice
    return () => {
      voice.stop()
      bossVoice.current = null
    }
  }, [bossVoiceUrl, voiceOn])
  useEffect(() => {
    if (!audioUrl || !voiceOn) return
    let voice: Voice | null = null
    let cancelled = false
    const before = bossVoice.current
    const start = () => {
      if (cancelled) return
      // Waiting for the boss is not the announcer being late: its budget starts over.
      voice = speak(audioUrl, before ? VOICE_BUDGET_MS : VOICE_BUDGET_MS - (performance.now() - askedAt))
    }
    if (before) void before.done.then(start)
    else start()
    return () => {
      cancelled = true
      voice?.stop()
    }
  }, [audioUrl, askedAt, voiceOn])
  const { summary, hits, boss } = result
  const stats = timingStats(hits.map((h) => h.deltaMs))
  const bins = new Array<number>(BINS).fill(0)
  for (const hit of hits) {
    bins[Math.max(0, Math.min(BINS - 1, Math.floor((hit.deltaMs + 135) / BIN_MS)))]++
  }
  const tallest = Math.max(1, ...bins)
  const suggested = clampOffset(offsetMs + stats.meanMs)
  const blocker = submitBlocker(result)
  const worthAdjusting = stats.count >= 20 && Math.abs(stats.meanMs) >= 8

  return (
    <section className="panel result">
      <p className="eyebrow">{title}</p>
      <div className="result-top">
        <div className={`rank rank-${summary.rank}`}>{summary.rank}</div>
        <div>
          <div className="score">{String(summary.score).padStart(7, '0')}</div>
          <div className="sub">
            ACC {(summary.accuracyBp / 100).toFixed(2)}% · MAX COMBO {summary.maxCombo}
          </div>
        </div>
      </div>

      {boss && (
        <div className={`boss-outcome ${boss.won ? 'boss-won' : 'boss-lost-fight'}`} data-testid="boss-outcome" data-won={boss.won}>
          <BossSprite seed={boss.seed} form={boss.form ?? 1} />
          <div>
            <p className="boss-verdict">{boss.own !== undefined ? (boss.won ? 'ชนะ! ทั้งปาร์ตี้ปราบบอสสำเร็จ' : 'บอสยังยืนอยู่ ชวนเพื่อนมาช่วยตีต่อ') : boss.won ? 'ชนะ! ปราบบอสสำเร็จ' : 'แพ้… เพลงจบแต่บอสยังรอด'}</p>
            {boss.line && (
              <p className="boss-line" data-testid="boss-line">
                “{boss.line}”
              </p>
            )}
            <p className="boss-detail">
              <b>{boss.name}</b>
              {boss.own !== undefined
                ? ` · รอบนี้คุณทำดาเมจ ${formatHp(boss.own)} · HP กลางเหลือราว ${formatHp(boss.maxHp - Math.min(boss.maxHp, boss.damage))} จาก ${formatHp(boss.maxHp)} (นับจริงเมื่อส่งคะแนน)`
                : boss.won
                ? ` · HP ${formatHp(boss.maxHp)} หมดเกลี้ยง (ทำดาเมจ ${formatHp(boss.damage)})`
                : ` · เหลือ HP ${formatHp(boss.maxHp - boss.damage)} จาก ${formatHp(boss.maxHp)} (${Math.ceil(((boss.maxHp - boss.damage) / boss.maxHp) * 100)}%)`}
            </p>
          </div>
        </div>
      )}
      {commentary && (
        <p className="commentary" data-testid="commentary">
          <span>
            {commentary.line.text}
            {debug && commentary.line.fallback && <small data-testid="commentary-fallback"> · debug: ประโยคสำรอง (Claude ใช้ไม่ได้)</small>}
          </span>
          {audioUrl && (
            <button type="button" className="voice-toggle" aria-pressed={voiceOn} data-testid="voice-toggle" onClick={() => onVoice(!voiceOn)}>
              {voiceOn ? '🔊 ปิดเสียงพากย์' : '🔇 เปิดเสียงพากย์'}
            </button>
          )}
        </p>
      )}
      {blocker && !chainSlot && <p className="warn">{blocker}</p>}
      <ul className="tally">
        <li className="grade-0">
          <b>{summary.perfect}</b>PERFECT
        </li>
        <li className="grade-1">
          <b>{summary.great}</b>GREAT
        </li>
        <li className="grade-2">
          <b>{summary.good}</b>GOOD
        </li>
        <li className="grade-3">
          <b>{summary.miss}</b>MISS
        </li>
      </ul>
      {summary.stray > 0 && <p className="hint">กดพลาด (ไม่โดนโน้ต) {summary.stray} ครั้ง ถูกหักคะแนนครั้งละเล็กน้อย</p>}

      <div className="timing">
        <h3>TIMING</h3>
        {stats.count === 0 ? (
          <p className="hint">ไม่มีโน้ตที่กดโดน จึงยังวัดจังหวะไม่ได้</p>
        ) : (
          <>
            <div className="histogram" role="img" aria-label="distribution of hit timing error">
              {bins.map((count, index) => (
                <i
                  key={index}
                  className={Math.abs((index - BINS / 2 + 0.5) * BIN_MS) <= 45 ? 'in-perfect' : ''}
                  style={{ height: `${(count / tallest) * 100}%` }}
                />
              ))}
            </div>
            <div className="histogram-axis">
              <span>เร็ว −135</span>
              <span>0</span>
              <span>+135 ช้า</span>
            </div>
            <p>
              เฉลี่ย <b>{formatMs(stats.meanMs)}</b> · แกว่ง ±{stats.spreadMs.toFixed(1)} ms · เร็ว {stats.early} / ช้า {stats.late}
            </p>
            {worthAdjusting && (
              <button type="button" className="btn btn-small" onClick={() => onApplyOffset(suggested)}>
                ปรับ offset เป็น {formatMs(suggested)}
              </button>
            )}
          </>
        )}
      </div>

      {chainSlot}
      <div className="row">
        {!chainSlot && (
          <button type="button" className="btn btn-primary" onClick={onRetry}>
            เล่นอีกรอบ
          </button>
        )}
        <button
          type="button"
          className="btn"
          onClick={() => {
            setCardError('')
            downloadCard({ title, summary, levelUrl }).catch((reason: unknown) => setCardError(String(reason)))
          }}
        >
          บันทึกการ์ดผล (.png)
        </button>
        <button type="button" className="btn" onClick={onHome}>
          {chainSlot ? 'หน้าแรก' : 'เลือกเพลงใหม่'}
        </button>
      </div>
      {cardError && <p className="warn">สร้างรูปไม่สำเร็จ: {cardError}</p>}
    </section>
  )
}
