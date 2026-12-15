/** Small pure helpers for showing chain data. */

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

/** USDT has 6 decimals. "1.5", "0.000001", "12" — no trailing zeros, never scientific notation. */
/** The gas coin's name: KUB on KUB Mainnet (chain 96), tKUB anywhere else. */
export function gasCoin(chainId: number): string {
  return chainId === 96 ? 'KUB' : 'tKUB'
}

/** The coin named in error messages; set once the server has said which chain this is. */
let coin = 'tKUB'
export function setChainForMessages(chainId: number) {
  coin = gasCoin(chainId)
}

export function formatUsdt(units: bigint): string {
  const negative = units < 0n
  const abs = negative ? -units : units
  const whole = abs / 1_000_000n
  const fraction = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

/** Link to a transaction on the explorer, or null on chains without one (local anvil). */
export function txUrl(explorerUrl: string, hash: string): string | null {
  return explorerUrl ? `${explorerUrl.replace(/\/+$/, '')}/tx/${hash}` : null
}

export function sameAddress(a: string | undefined | null, b: string | undefined | null): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase()
}

const REVERTS: Record<string, string> = {
  RoundTooYoung: 'รอบนี้ยังปิดไม่ได้ ต้องรอให้ครบเวลาขั้นต่ำก่อน',
  RoundEmpty: 'รอบนี้ยังไม่มีใครจ่ายเล่น จึงไม่มีอะไรให้ปิด',
  NotLevelOwner: 'เฉพาะเจ้าของ NFT ของด่านนี้ที่ปิดรอบได้',
  NotWinner: 'เฉพาะอันดับ 1 ของรอบที่ปิดแล้วที่รับรางวัลได้',
  PrizeAlreadyClaimed: 'รางวัลของรอบนี้ถูกรับไปแล้ว',
  RoundNotClosed: 'รอบนี้ยังไม่ปิด',
  NothingToWithdraw: 'ยังไม่มียอดให้ถอน',
  ScoreAlreadySubmitted: 'รอบการเล่นนี้ส่งคะแนนไปแล้ว',
  SignatureExpired: 'ลายเซ็นคะแนนหมดอายุ กดส่งอีกครั้งเพื่อขอใหม่',
  RoundOver: 'รอบที่จ่ายเล่นไว้ถูกปิดไปแล้ว',
  BadSignature: 'ลายเซ็นคะแนนไม่ถูกต้อง',
  NotYourPlay: 'รอบการเล่นนี้เป็นของ wallet อื่น',
  FaucetCooldown: 'ขอ USDT ทดสอบได้ชั่วโมงละครั้ง',
  ERC20InsufficientBalance: 'USDT ไม่พอ',
  ERC20InsufficientAllowance: 'ยังไม่ได้อนุมัติให้ใช้ USDT',
}

/** Turns whatever a wallet or RPC threw into one line a player can act on. */
export function explainError(reason: unknown): string {
  const text = reason instanceof Error ? `${(reason as { shortMessage?: string }).shortMessage ?? ''} ${reason.message}` : String(reason)
  for (const [name, message] of Object.entries(REVERTS)) {
    if (text.includes(name)) return message
  }
  if (/user rejected|user denied|rejected the request/i.test(text)) return 'ยกเลิกใน wallet'
  if (/insufficient funds/i.test(text)) return `${coin} ไม่พอจ่ายค่า gas`
  const short = reason instanceof Error ? ((reason as { shortMessage?: string }).shortMessage ?? reason.message) : text
  return short.split('\n')[0].slice(0, 160)
}
