/**
 * Guest play: a throwaway wallet made in the browser, so someone with no wallet and no gas
 * coin can play. The guest only signs messages; the server's relayer sends the transactions.
 *
 * The key lives in localStorage, readable by anything running on this page. It is for test
 * tokens on a demo, not for anything of value.
 */
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { ChainInfo } from './api'

type Hex = `0x${string}`
type Store = Pick<Storage, 'getItem' | 'setItem'>

const KEY = 'beatmint.guest.key'
const MAX_UINT256 = 2n ** 256n - 1n

export interface Burner {
  address: Hex
  privateKey: Hex
}

/** The guest wallet for this browser, made on first use. Null where storage is unavailable. */
export function loadBurner(store: Store | undefined = safeStorage()): Burner | null {
  if (!store) return null
  try {
    let privateKey = store.getItem(KEY) as Hex | null
    if (!privateKey || !/^0x[0-9a-f]{64}$/.test(privateKey)) {
      privateKey = generatePrivateKey()
      store.setItem(KEY, privateKey)
    }
    return { address: privateKeyToAccount(privateKey).address, privateKey }
  } catch {
    return null
  }
}

/**
 * The address of this browser's guest wallet if it has one already; never makes one. Sent
 * along when a song is asked for, so the server can count songs per player.
 */
export function guestAddress(store: Pick<Storage, 'getItem'> | undefined = safeStorage()): Hex | null {
  try {
    const privateKey = store?.getItem(KEY)
    return privateKey && /^0x[0-9a-f]{64}$/.test(privateKey) ? privateKeyToAccount(privateKey as Hex).address : null
  } catch {
    return null
  }
}

function safeStorage(): Store | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

/** What the guest signs to let the relayer pay for one play. Mirrors `ArcadeVault.hashPlay`. */
export function playTypedData(info: ChainInfo, player: Hex, levelId: number, nonce: bigint, deadline: bigint) {
  return {
    domain: { name: 'BeatMint', version: '1', chainId: info.chainId, verifyingContract: info.vault },
    types: {
      Play: [
        { name: 'player', type: 'address' },
        { name: 'levelId', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Play',
    message: { player, levelId: BigInt(levelId), nonce, deadline },
  } as const
}

/** What the guest signs to let the vault take their USDT (ERC-2612). The spender is always the vault. */
export function permitTypedData(info: ChainInfo, owner: Hex, nonce: bigint, deadline: bigint) {
  return {
    domain: { name: 'Mock USDT', version: '1', chainId: info.chainId, verifyingContract: info.usdt },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: { owner, spender: info.vault, value: MAX_UINT256, nonce, deadline },
  } as const
}

export async function signPlay(burner: Burner, info: ChainInfo, levelId: number, nonce: bigint, deadline: bigint): Promise<Hex> {
  return privateKeyToAccount(burner.privateKey).signTypedData(playTypedData(info, burner.address, levelId, nonce, deadline))
}

/** Splits a 65-byte signature into the v, r, s that `permit` takes. */
export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('not a 65-byte signature')
  const v = parseInt(signature.slice(130), 16)
  return { r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}`, v: v < 27 ? v + 27 : v }
}

export async function signPermit(burner: Burner, info: ChainInfo, nonce: bigint, deadline: bigint) {
  const signature = await privateKeyToAccount(burner.privateKey).signTypedData(permitTypedData(info, burner.address, nonce, deadline))
  return { deadline: Number(deadline), ...splitSignature(signature) }
}

async function relay<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`/api/guest/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const failure = (await response.json().catch(() => null)) as { error?: string; message?: string } | null
    throw Object.assign(new Error(RELAY_ERRORS[failure?.error ?? ''] ?? failure?.message ?? `HTTP ${response.status}`), { code: failure?.error })
  }
  return (await response.json()) as T
}

const RELAY_ERRORS: Record<string, string> = {
  slow_down: 'ส่งรายการถี่เกินไป รอสักครู่แล้วลองใหม่',
  free_plays_used: 'รอบฟรีหมดแล้ว ขอบคุณที่เล่น',
  faucet_cooldown: 'USDT ทดสอบของ guest หมด และเพิ่งขอไปไม่ถึงหนึ่งชั่วโมง',
  relayer_not_configured: 'server นี้ยังไม่เปิดให้เล่นแบบ guest',
  chain_unreachable: 'ติดต่อ chain ไม่ได้ หรือ chain ยังไม่ยืนยันรายการ ลองใหม่',
}

export interface Relayed {
  txHash: Hex
}

export const guestApi = {
  setup: (player: Hex, permit: Awaited<ReturnType<typeof signPermit>> | null) => relay<{ funded: boolean; approved: boolean }>('setup', { player, permit }),
  play: (player: Hex, levelId: number, deadline: bigint, signature: Hex) =>
    relay<Relayed & { playId: number }>('play', { player, levelId, deadline: Number(deadline), signature }),
  score: (playId: number, score: number, deadline: number, signature: Hex) => relay<Relayed>('score', { playId, score, deadline, signature }),
  claim: (player: Hex, levelId: number, round: number) => relay<Relayed>('claim', { player, levelId, round }),
}

/** The relayer's gas coin balance, for the host screen. Null when guest play is off or the server is unreachable. */
export interface RelayerStatus {
  address: Hex
  balanceWei: string
  lowBalanceWei: string
  low: boolean
  /** Mainnet only: the relayer's own USDT, which pays the guests' play fees. */
  usdt: { balance: string; allowance: string; fee: string; low: boolean; approved: boolean; appointed: boolean; playsLeft: string; playsLeftByGas: string; playsLeftByUsdt: string; playsPerGuest: number } | null
}

export async function loadRelayerStatus(): Promise<RelayerStatus | null> {
  try {
    const response = await fetch('/api/relayer', { signal: AbortSignal.timeout(4000) })
    return response.ok ? ((await response.json()) as RelayerStatus) : null
  } catch {
    return null
  }
}
