import { useCallback, useState } from 'react'

export interface Settings {
  /** Subtracted from the audio clock before judging and drawing. Positive = the player hears/presses late. */
  offsetMs: number
  /** Time a note takes to fall from the top of the lane to the hit line. */
  travelMs: number
  /** Shows per-hit timing error while playing. */
  debug: boolean
}

export const DEFAULT_SETTINGS: Settings = { offsetMs: 0, travelMs: 1100, debug: false }
const STORAGE_KEY = 'beatmint.settings.v1'

export function clampOffset(ms: number): number {
  return Math.max(-300, Math.min(300, Math.round(ms)))
}

export function parseSettings(raw: string | null): Settings {
  if (!raw) return DEFAULT_SETTINGS
  try {
    const saved = JSON.parse(raw) as Partial<Settings>
    return {
      offsetMs: typeof saved.offsetMs === 'number' ? clampOffset(saved.offsetMs) : DEFAULT_SETTINGS.offsetMs,
      travelMs: typeof saved.travelMs === 'number' ? Math.max(500, Math.min(2500, saved.travelMs)) : DEFAULT_SETTINGS.travelMs,
      debug: saved.debug === true,
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function useSettings(): [Settings, (change: Partial<Settings>) => void] {
  const [settings, setSettings] = useState(() => parseSettings(localStorage.getItem(STORAGE_KEY)))
  const update = useCallback((change: Partial<Settings>) => {
    setSettings((current) => {
      const next = { ...current, ...change }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      return next
    })
  }, [])
  return [settings, update]
}
