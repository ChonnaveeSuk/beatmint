import type { BossData } from '../boss'
import type { Beatmap, Summary } from '../engine'

/** What `/api/config` reports about the deployment. */
export interface ChainInfo {
  chainId: number
  rpcUrl: string
  explorerUrl: string
  usdt: `0x${string}`
  levels: `0x${string}`
  vault: `0x${string}`
  scoreSigner: `0x${string}` | null
  /** Address that pays gas for guests; null when guest play is off. */
  relayer: `0x${string}` | null
  /** Where the server says the site is reachable from other devices. */
  publicBaseUrl: string | null
  /** `auto`: EIP-1559 where the chain has a base fee. `legacy`: always the old format (set TX_TYPE=legacy on the server). */
  txType: 'auto' | 'legacy'
  /** Set when the server refuses to mint: `temporary_public_url` means its address will not last. */
  mintBlocked: string | null
  /** The wallet the server mints with for the host screen; null when it has no key for that. */
  hostMinter: `0x${string}` | null
  /** False when the server has no HOST_PASSCODE: the host screen is then closed. */
  hostOpen: boolean
}

/** Null when the server is unreachable or has no contracts configured: the game then runs without chain features. */
export async function loadChainInfo(): Promise<ChainInfo | null> {
  try {
    const response = await fetch('/api/config', { signal: AbortSignal.timeout(4000) })
    if (!response.ok) return null
    const body = (await response.json()) as { chain?: ChainInfo | null; publicBaseUrl?: string; mintBlocked?: string | null; host?: boolean }
    if (!body.chain) return null
    // The server may hand out a path (`/rpc`) that this web server proxies to the chain.
    return { ...body.chain, rpcUrl: new URL(body.chain.rpcUrl, window.location.origin).href, publicBaseUrl: body.publicBaseUrl ?? null, mintBlocked: body.mintBlocked ?? null, hostMinter: body.chain.hostMinter ?? null, hostOpen: body.host === true }
  } catch {
    return null
  }
}

/** Reads the server's `{error, message}` body; falls back to the HTTP status. */
async function failure(response: Response): Promise<Error & { code?: string }> {
  let code: string | undefined
  let message = `HTTP ${response.status}`
  try {
    const body = (await response.json()) as { error?: string; message?: string }
    code = body.error
    if (body.message) message = body.message
  } catch {
    // not JSON
  }
  return Object.assign(new Error(message), { code })
}

/** Stores the level on the server and returns the token URI to mint with. */
export async function uploadLevel(hash: string, title: string, beatmap: Beatmap, audio: { bytes: ArrayBuffer; type: string }, prompt?: string): Promise<string> {
  const saved = await fetch(`/api/levels/${hash}/beatmap`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, prompt, beatmap }),
  })
  if (!saved.ok) throw await failure(saved)
  const { tokenUri } = (await saved.json()) as { tokenUri: string }
  const stored = await fetch(`/api/levels/${hash}/audio`, { method: 'PUT', headers: { 'content-type': audio.type }, body: audio.bytes })
  if (!stored.ok) throw await failure(stored)
  return tokenUri
}

export interface LevelMetadata {
  name: string
  /** The prompt the song was made from, when the creator's browser recorded one. */
  prompt?: string | null
  attributes?: { trait_type: string; value: string | number }[]
  /** The level's boss, when it has one. */
  boss?: BossData | null
}

export async function fetchMetadata(hash: string): Promise<LevelMetadata | null> {
  const response = await fetch(`/api/levels/${hash}/metadata.json`)
  return response.ok ? ((await response.json()) as LevelMetadata) : null
}

export async function fetchBeatmap(hash: string): Promise<Beatmap> {
  const response = await fetch(`/api/levels/${hash}/beatmap.json`)
  if (!response.ok) throw await failure(response)
  return (await response.json()) as Beatmap
}

/** Where a level's song is: `opus` is the smaller copy (the server sends the original when it has none). The names end like files so that a CDN keeps them. */
export function audioPath(hash: string, format?: 'opus'): string {
  return `/api/levels/${hash}/${format ? 'audio.webm' : 'audio.bin'}`
}

export async function fetchAudio(hash: string, format?: 'opus'): Promise<ArrayBuffer> {
  const response = await fetch(audioPath(hash, format))
  if (!response.ok) throw await failure(response)
  return response.arrayBuffer()
}

export interface SignedScore {
  playId: number
  levelId: number
  score: number
  deadline: number
  signature: `0x${string}`
  summary: Summary
}

export interface ScoreRequest {
  playId: number
  levelId: number
  player: string
  inputLog: { tMs: number; lane: number }[]
  /** The player's signature over this play, level and log (see claim.ts). */
  playerSignature: `0x${string}`
  auto: boolean
  debug: boolean
}

export async function requestScore(request: ScoreRequest): Promise<SignedScore> {
  const response = await fetch('/api/scores', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (!response.ok) throw await failure(response)
  return (await response.json()) as SignedScore
}
