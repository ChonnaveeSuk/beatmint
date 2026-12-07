/** Features the server switches on for everyone who opens the page. */
export interface Features {
  /** BOSS_MODE on the server: every level has a boss to fight. */
  bossMode: boolean
}

export const NO_FEATURES: Features = { bossMode: false }

/** Reads the flags from an `/api/config` body. Anything missing or malformed counts as off. */
export function featuresFrom(body: unknown): Features {
  const config = (body ?? {}) as { bossMode?: unknown }
  return { bossMode: config.bossMode === true }
}

/** Everything off when the server cannot be reached: the game then runs as it always has. */
export async function loadFeatures(): Promise<Features> {
  try {
    const response = await fetch('/api/config', { signal: AbortSignal.timeout(4000) })
    if (!response.ok) return NO_FEATURES
    return featuresFrom(await response.json())
  } catch {
    return NO_FEATURES
  }
}
