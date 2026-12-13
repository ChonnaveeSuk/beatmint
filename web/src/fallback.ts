/**
 * Backup levels that ship inside the web build, so the game can be shown with no API,
 * no chain and no network. `public/fallback/manifest.json` lists audio files placed next
 * to it; the built-in synthesised loop is always available even if that list is empty.
 */
export interface FallbackLevel {
  title: string
  /** Path relative to /fallback/, e.g. "neon-run.mp3". */
  audio: string
  /** The tempo the song was asked for, which the engine uses to settle half and double time. */
  askedBpm?: number
}

export function parseManifest(raw: unknown): FallbackLevel[] {
  const levels = (raw as { levels?: unknown } | null)?.levels
  if (!Array.isArray(levels)) return []
  return levels
    .filter(
      (level): level is FallbackLevel =>
        typeof level?.title === 'string' &&
        typeof level?.audio === 'string' &&
        // Only plain file names: nothing that could point outside the fallback folder.
        /^[\w.-]+$/.test(level.audio),
    )
    .map(({ title, audio, askedBpm }) => ({ title, audio, ...(typeof askedBpm === 'number' && askedBpm > 0 ? { askedBpm } : {}) }))
}

export async function loadFallbackLevels(): Promise<FallbackLevel[]> {
  try {
    const response = await fetch('/fallback/manifest.json')
    return response.ok ? parseManifest(await response.json()) : []
  } catch {
    return []
  }
}

export async function fetchFallbackAudio(level: FallbackLevel): Promise<ArrayBuffer> {
  const response = await fetch(`/fallback/${level.audio}`)
  if (!response.ok) throw new Error(`fallback audio ${level.audio}: HTTP ${response.status}`)
  return response.arrayBuffer()
}
