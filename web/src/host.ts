/** Helpers for the host screen (the page shown on the projector). */

export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\./.test(hostname)
}

/**
 * The address phones should open for a level. A phone cannot reach "localhost" on the host
 * machine, so when the host page itself was opened that way the server's PUBLIC_BASE_URL is
 * used instead, if it points somewhere else. `reachable` is false when neither will work.
 */
export function joinUrl(origin: string, publicBaseUrl: string | null, levelId: number): { url: string; reachable: boolean } {
  const path = `/#/level/${levelId}`
  const usable = (base: string): boolean => {
    try {
      return !isLoopback(new URL(base).hostname)
    } catch {
      return false
    }
  }
  if (usable(origin)) return { url: origin.replace(/\/$/, '') + path, reachable: true }
  if (publicBaseUrl && usable(publicBaseUrl)) return { url: publicBaseUrl.replace(/\/$/, '') + path, reachable: true }
  return { url: origin.replace(/\/$/, '') + path, reachable: false }
}

/** How many paid plays a round's pool stands for: each play adds the fee minus the creator's 70%. */
export function playsInRound(pool: bigint, fee: bigint): number {
  const perPlay = fee - (fee * 7000n) / 10000n
  return perPlay > 0n ? Number(pool / perPlay) : 0
}

/** Whole and fractional gas coin from wei, to three decimals, for the relayer line. */
export function formatCoin(wei: bigint): string {
  const milli = wei / 10n ** 15n
  return `${milli / 1000n}.${String(milli % 1000n).padStart(3, '0')}`
}
