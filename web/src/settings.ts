import { useCallback, useState } from 'react'

export interface Settings {
  /** Subtracted from the audio clock before judging and drawing. Positive = the player hears/presses late. */
  offsetMs: number
  /** False until the player calibrates or sets the offset; until then the browser's reported output latency is used. */
  calibrated: boolean
  /** Time a note takes to fall from the top of the lane to the hit line. */
  travelMs: number
  /** Shows per-hit timing error while playing. */
  debug: boolean
  /** Feature flag: read the audio clock between its steps (see game/clock.ts). Off unless the measured clock step is too coarse. */
  preciseClock: boolean
  /** Hit, combo and countdown sounds. The song itself is not affected. */
  sfx: boolean
  /** The announcer's spoken line after a run. The line is still shown when this is off. */
  voice: boolean
  /** A very short buzz on each hit, on phones that can vibrate. */
  vibrate: boolean
  /** "ลูกเล่น: เต็ม / น้อย" in the play screen; null until the player picks, when the device's reduced-motion setting decides. */
  effects: EffectsLevel | null
  /** True once the player has been offered calibration before a first play (taken or skipped). */
  calibrateAsked: boolean
}

/** How much the play screen moves: every effect, or the light set (as with reduced motion). */
export type EffectsLevel = 'full' | 'lite'

export const DEFAULT_SETTINGS: Settings = { offsetMs: 0, calibrated: false, travelMs: 1100, debug: false, preciseClock: false, sfx: true, voice: true, vibrate: true, effects: null, calibrateAsked: false }
const STORAGE_KEY = 'beatmint.settings.v1'

export function clampOffset(ms: number): number {
  return Math.max(-300, Math.min(300, Math.round(ms)))
}

/**
 * The offset actually applied. Sound scheduled at audio time T is heard `outputLatency`
 * later, so an uncalibrated player would otherwise be judged late by that much
 * (10-40 ms on wired output, 150 ms or more on Bluetooth).
 */
export function resolveOffsetMs(settings: Settings, reportedLatencySeconds: number | undefined): number {
  if (settings.calibrated) return settings.offsetMs
  const latency = Number.isFinite(reportedLatencySeconds) ? (reportedLatencySeconds as number) : 0
  return clampOffset(Math.max(0, latency) * 1000)
}

/**
 * The effects in play: the player's choice, or, until there is one, full unless the device
 * asks for reduced motion.
 */
export function effectsLevel(settings: Settings, reducedMotion: boolean): EffectsLevel {
  return settings.effects ?? (reducedMotion ? 'lite' : 'full')
}

/** A first-time player is offered calibration once, before their first real play. */
export function shouldOfferCalibration(settings: Settings, autoPlay: boolean): boolean {
  return !autoPlay && !settings.calibrated && !settings.calibrateAsked
}

export function parseSettings(raw: string | null): Settings {
  if (!raw) return DEFAULT_SETTINGS
  try {
    const saved = JSON.parse(raw) as Partial<Settings>
    return {
      offsetMs: typeof saved.offsetMs === 'number' ? clampOffset(saved.offsetMs) : DEFAULT_SETTINGS.offsetMs,
      travelMs: typeof saved.travelMs === 'number' ? Math.max(500, Math.min(2500, saved.travelMs)) : DEFAULT_SETTINGS.travelMs,
      debug: saved.debug === true,
      preciseClock: saved.preciseClock === true,
      sfx: saved.sfx !== false,
      voice: saved.voice !== false,
      vibrate: saved.vibrate !== false,
      effects: saved.effects === 'full' || saved.effects === 'lite' ? saved.effects : null,
      calibrateAsked: saved.calibrateAsked === true,
      calibrated: saved.calibrated === true || (saved.calibrated === undefined && typeof saved.offsetMs === 'number' && saved.offsetMs !== 0),
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

/** The saved settings, or null when storage cannot be read (private mode, blocked cookies). */
function readSaved(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

export function useSettings(): [Settings, (change: Partial<Settings>) => void] {
  const [settings, setSettings] = useState(() => parseSettings(readSaved()))
  const update = useCallback((change: Partial<Settings>) => {
    setSettings((current) => {
      const next = { ...current, ...change }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        // Not remembered, but still in effect until the page closes.
      }
      return next
    })
  }, [])
  return [settings, update]
}
