/**
 * The host's passcode: the host screen and what only it may do (a song at the server's
 * cost, a mint with the server's key) are behind HOST_PASSCODE on the server. Players who
 * scan the QR code never see any of this.
 */

const STORE = 'beatmint.hostPasscode'

/** Kept for this tab only: closing it forgets the passcode. */
export function storedPasscode(): string | null {
  try {
    return sessionStorage.getItem(STORE)
  } catch {
    return null
  }
}

export function rememberPasscode(passcode: string | null) {
  try {
    if (passcode === null) sessionStorage.removeItem(STORE)
    else sessionStorage.setItem(STORE, passcode)
  } catch {
    // Storage is off: the passcode is asked for again after a reload.
  }
}

/** A header may only carry bytes, so a passcode with Thai letters goes as its UTF-8 bytes. */
export function passcodeHeader(passcode: string): string {
  return String.fromCharCode(...new TextEncoder().encode(passcode.trim()))
}

/** The header that lets a request through the host's routes. */
export function hostHeaders(passcode = storedPasscode()): Record<string, string> {
  return passcode ? { 'x-host-passcode': passcodeHeader(passcode) } : {}
}

export type PasscodeAnswer =
  | { ok: true }
  /** `off`: the server has no HOST_PASSCODE. `blocked`: too many wrong tries from this address. */
  | { ok: false; reason: 'wrong' | 'blocked' | 'off' | 'unreachable'; message: string }

/** What the server said to a passcode, from its status and `{error, message}` body. */
export function passcodeAnswer(status: number, body: { error?: string; message?: string } | null): PasscodeAnswer {
  if (status === 204 || status === 200) return { ok: true }
  const seconds = /(\d+) seconds/.exec(body?.message ?? '')?.[1]
  if (status === 429) return { ok: false, reason: 'blocked', message: `ใส่รหัสผิดหลายครั้งเกินไป ลองใหม่ในอีก ${seconds ?? '60'} วินาที` }
  if (status === 401) return { ok: false, reason: 'wrong', message: 'รหัสไม่ถูกต้อง' }
  if (status === 503 && body?.error === 'host_off') return { ok: false, reason: 'off', message: 'server ยังไม่ได้ตั้ง HOST_PASSCODE หน้า host จึงปิดอยู่' }
  return { ok: false, reason: 'unreachable', message: `ติดต่อ server ไม่ได้ (HTTP ${status})` }
}

export async function checkPasscode(passcode: string): Promise<PasscodeAnswer> {
  try {
    const response = await fetch('/api/host/session', { method: 'POST', headers: hostHeaders(passcode), signal: AbortSignal.timeout(8000) })
    return passcodeAnswer(response.status, response.status === 204 ? null : ((await response.json().catch(() => null)) as { error?: string; message?: string } | null))
  } catch {
    return { ok: false, reason: 'unreachable', message: 'ติดต่อ server ไม่ได้ ลองใหม่อีกครั้ง' }
  }
}

/** Asks the server to mint a level it holds with its own key; returns the new level's id. */
export async function mintOnServer(hash: string): Promise<number> {
  const response = await fetch('/api/host/mint', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...hostHeaders() },
    body: JSON.stringify({ hash }),
  })
  const body = (await response.json().catch(() => null)) as { levelId?: number; message?: string } | null
  if (!response.ok || typeof body?.levelId !== 'number') throw new Error(body?.message ?? `HTTP ${response.status}`)
  return body.levelId
}

/**
 * Asks the server to close the round of a level it owns (one minted from the host screen),
 * with its own key: the next form of the boss comes in. Returns the new round on chain.
 */
export async function closeRoundOnServer(levelId: number): Promise<{ round: number | null; txHash: string }> {
  const response = await fetch('/api/host/close-round', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...hostHeaders() },
    body: JSON.stringify({ levelId }),
  })
  const body = (await response.json().catch(() => null)) as { round?: number | null; txHash?: string; message?: string } | null
  if (!response.ok || typeof body?.txHash !== 'string') throw new Error(body?.message ?? `HTTP ${response.status}`)
  return { round: typeof body.round === 'number' ? body.round : null, txHash: body.txHash }
}

/** Who wrote the last brief of a song on this server: a language model, or the built-in rewrite. */
export interface LastBrief {
  /** "Tencent", "Gemini", "Claude" or "built-in". */
  provider: string
  model: string | null
  seconds: number | null
  /** The providers asked first whose answers were not used, each with the reason in Thai. */
  skipped?: { provider: string; why: string }[]
}

/** The host screen's line about it, or null when there is nothing to say (no brief yet, MOCK_AI). */
export function briefText(brief: LastBrief | null): string | null {
  if (!brief) return null
  const skipped = (brief.skipped ?? []).map((entry) => ` · ${entry.provider} ถูกข้าม: ${entry.why}`).join('')
  if (brief.provider === 'built-in') return `brief ล่าสุด: ไม่มี LLM ตอบ ใช้ตัวสำรองในเครื่อง${skipped}`
  const model = brief.model ? ` · ${brief.model}` : ''
  const seconds = typeof brief.seconds === 'number' ? ` · ${brief.seconds.toFixed(1)} วิ` : ''
  return `brief ล่าสุดเขียนโดย ${brief.provider}${model}${seconds}${skipped}`
}

/** Asks the server who wrote the last brief. Null when it cannot say: this line is never an error on screen. */
export async function fetchLastBrief(): Promise<LastBrief | null> {
  try {
    const response = await fetch('/api/host/llm', { headers: hostHeaders(), signal: AbortSignal.timeout(6000) })
    if (!response.ok) return null
    const body = (await response.json()) as { brief?: LastBrief | null }
    return body.brief ?? null
  } catch {
    return null
  }
}
