/** Features the server switches on for everyone who opens the page. */
export interface Features {
  /** BOSS_MODE on the server: every level has a boss to fight. */
  bossMode: boolean
  /**
   * PUBLIC_CREATE on the server: players may make levels from the home screen. False only
   * when the server says so: then levels are made at the host screen alone.
   */
  publicCreate: boolean
}

export const NO_FEATURES: Features = { bossMode: false, publicCreate: true }

/** Reads the flags from an `/api/config` body. Anything missing or malformed counts as off. */
export function featuresFrom(body: unknown): Features {
  const config = (body ?? {}) as { bossMode?: unknown; publicCreate?: unknown }
  return { bossMode: config.bossMode === true, publicCreate: config.publicCreate !== false }
}

/**
 * Everything off when the server cannot be reached: the game then runs as it always has.
 * One slow answer on a crowded network must not switch a feature off for the whole visit,
 * so a timeout or a network error is asked again.
 */
export async function loadFeatures(attempts = 3, pauseMs = 1500): Promise<Features> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch('/api/config', { signal: AbortSignal.timeout(4000) })
      // A site with no server behind it answers 404: asking again would not help.
      if (response.ok) return featuresFrom(await response.json())
      if (response.status === 404) return NO_FEATURES
    } catch {
      // Timed out or offline: try again.
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, pauseMs))
  }
  return NO_FEATURES
}
