/**
 * The cross-chain mirror: with SOLANA_MIRROR=1 the server writes every mint and every closed
 * round to Solana devnet as a memo. This is what the web app needs to link to them.
 */

/** From `/api/config`; null while the mirror is off. */
export interface SolanaInfo {
  cluster: string
  explorerUrl: string
  /** The wallet that writes the memos. */
  address: string
}

export interface Mirror {
  event: 'mint' | 'close'
  kubTx: string
  levelId: number
  /** `pending`: on its way. `failed`: given up after the retries; KUB is not affected. */
  status: 'pending' | 'confirmed' | 'failed'
  /** The Solana transaction, once it is confirmed. */
  signature: string | null
}

/** Link to a transaction on Solscan. Mainnet is Solscan's default, so any other cluster is named. */
export function solanaTxUrl(info: SolanaInfo, signature: string): string {
  const cluster = info.cluster === 'mainnet-beta' ? '' : `?cluster=${encodeURIComponent(info.cluster)}`
  return `${info.explorerUrl.replace(/\/+$/, '')}/tx/${signature}${cluster}`
}

/** The newest `limit` memos, oldest first: the mint is kept in front however many rounds were closed. */
export function shownMirrors(mirrors: Mirror[], limit = 4): Mirror[] {
  if (mirrors.length <= limit) return mirrors
  const mint = mirrors.find((mirror) => mirror.event === 'mint')
  const rest = mirrors.filter((mirror) => mirror !== mint)
  return mint ? [mint, ...rest.slice(-(limit - 1))] : rest.slice(-limit)
}

/** How long until the list is read again: soon while a memo is on its way, seldom otherwise. */
export function nextPollMs(mirrors: Mirror[]): number {
  return mirrors.some((mirror) => mirror.status === 'pending') ? 3000 : 30_000
}

const CHANGED = 'beatmint:solana-mirror'

/** Tells every list on the page that there may be a new memo. */
export function mirrorsChanged() {
  window.dispatchEvent(new Event(CHANGED))
}

export function onMirrorsChanged(listener: () => void): () => void {
  window.addEventListener(CHANGED, listener)
  return () => window.removeEventListener(CHANGED, listener)
}

/** A level's memos; an empty list when the server cannot say (the mirror is a bonus, never an error on screen). */
export async function fetchMirrors(levelId: number): Promise<Mirror[]> {
  try {
    const response = await fetch(`/api/solana/level/${levelId}`, { signal: AbortSignal.timeout(6000) })
    if (!response.ok) return []
    const body = (await response.json()) as { mirrors?: Mirror[] }
    return Array.isArray(body.mirrors) ? body.mirrors : []
  } catch {
    return []
  }
}

/**
 * Names a KUB transaction this browser's wallet sent (a mint, a closed round), so the server
 * mirrors it like its own. The server checks the receipt itself. Never throws and is never
 * waited for: whatever happens here, the transaction on KUB is done.
 */
export async function reportKubTx(txHash: string): Promise<void> {
  try {
    await fetch('/api/solana/mirror', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txHash }),
      signal: AbortSignal.timeout(15_000),
    })
    mirrorsChanged()
  } catch {
    // The mirror is a bonus.
  }
}

/** The contract calls whose transactions are mirrored. */
export function isMirrored(functionName: string): boolean {
  return functionName === 'mint' || functionName === 'closeRound'
}
