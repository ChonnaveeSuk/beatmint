/** How a finished run was produced; decides whether it may be sent for signing. */
export interface RunFlags {
  /** AUTO PLAY pressed the keys. */
  auto: boolean
  /** The timing debug panel was on. */
  debug: boolean
}

/**
 * Why a run cannot go on the leaderboard, or null when it can. The server applies the same
 * rule (and also inspects the input log), so this is for telling the player early, not for
 * security.
 */
export function submitBlocker(run: RunFlags): string | null {
  if (run.auto) return 'ผลจาก AUTO PLAY ส่งขึ้น leaderboard ไม่ได้'
  if (run.debug) return 'ผลที่เล่นในโหมด debug ส่งขึ้น leaderboard ไม่ได้ ปิด debug แล้วเล่นใหม่'
  return null
}

/** Where the one automatic submission of a guest's play is remembered in this browser. */
export function autoSubmitKey(chainId: number, vault: string, playId: number): string {
  return `beatmint.autosubmit.${chainId}.${vault.toLowerCase()}.${playId}`
}

const claimedThisPage = new Set<string>()

/**
 * Claims the one automatic submission a play gets in this browser: true the first time, false
 * ever after (the result shown again, or a reload followed by the same open play played
 * again). After a false the player sends with the button, so nothing is sent twice by
 * itself. Storage may be unavailable: then it is once per page.
 */
export function claimAutoSubmit(key: string, store: Pick<Storage, 'getItem' | 'setItem'> | null = safeLocalStorage()): boolean {
  if (claimedThisPage.has(key)) return false
  claimedThisPage.add(key)
  try {
    if (store?.getItem(key) != null) return false
    store?.setItem(key, String(Date.now()))
  } catch {
    // Private mode or a full store: the set above still allows one per page.
  }
  return true
}

/** True when this play was already sent by itself in this browser or on this page (a read only). */
export function autoSubmitClaimed(key: string, store: Pick<Storage, 'getItem'> | null = safeLocalStorage()): boolean {
  if (claimedThisPage.has(key)) return true
  try {
    return store?.getItem(key) != null
  } catch {
    return false
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
