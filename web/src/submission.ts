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
