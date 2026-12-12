import type { BossData } from './boss'
import type { Difficulty, Summary } from './engine'

/** What the server decided about a song before making it. */
export interface SongPlan {
  id: string
  title: string
  difficulty: Difficulty
  musicPrompt: string
  bpm: number
  /** True when the song is the server's built-in test loop, not real generated music. */
  mock: boolean
  /** True when the language model could not be used and the server's built-in rewrite of the prompt went to the music service. */
  fallback?: boolean
}

export interface SongStatus {
  stage: 'planning' | 'composing'
  title?: string
  bpm?: number
  /** What the music service is being asked for, as rewritten from the player's prompt. */
  musicPrompt?: string
  /** True when the brief is the server's built-in rewrite, because the language model could not be used. */
  fallback?: boolean
}

export interface GeneratedSong {
  plan: SongPlan
  audioUrl: string
  cached: boolean
  /** The level's boss, when the server runs with boss mode on. */
  boss?: BossData | null
}

export const MAX_PROMPT_CHARS = 300

/** `mock` when the server makes songs with its stand-ins, `live` with the real services, null when it cannot make songs at all. */
export type AiMode = 'mock' | 'live' | null

export async function loadAiMode(attempts = 3, pauseMs = 1500): Promise<AiMode> {
  // One slow answer on a crowded network must not leave the page without its prompt box.
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch('/api/config', { signal: AbortSignal.timeout(4000) })
      if (response.ok) return ((await response.json()) as { ai?: AiMode }).ai ?? null
      // A site with no server behind it answers 404: asking again would not help.
      if (response.status === 404) return null
    } catch {
      // Timed out or offline: try again.
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, pauseMs))
  }
  return null
}

export interface ServerEvent {
  event: string
  data: string
}

/**
 * Splits what has arrived of a server-sent event stream into complete events and the
 * unfinished tail, which the caller passes back in with the next chunk.
 */
export function parseEvents(buffer: string): { events: ServerEvent[]; rest: string } {
  const blocks = buffer.replace(/\r\n/g, '\n').split('\n\n')
  const rest = blocks.pop() ?? ''
  const events: ServerEvent[] = []
  for (const block of blocks) {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') })
  }
  return { events, rest }
}

/** What to show while a song is being made. Every line reflects a stage the server reported. */
export function statusText(status: SongStatus): string {
  if (status.stage === 'planning') return 'AI กำลังคิดชื่อเพลงและแนวดนตรี…'
  return status.title ? `กำลังแต่งเพลง "${status.title}"${status.bpm ? ` · ${status.bpm} BPM` : ''}…` : 'กำลังแต่งเพลง…'
}

/** Asks the server for a song and reports each stage as the server reaches it. */
export async function generateSong(
  prompt: string,
  onStatus: (status: SongStatus) => void,
  signal?: AbortSignal,
  /** The host screen asks its own route, with the host's passcode. */
  via: { url: string; headers: Record<string, string> } = { url: '/api/songs', headers: {} },
): Promise<GeneratedSong> {
  const response = await fetch(via.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...via.headers },
    body: JSON.stringify({ prompt }),
    signal,
  })
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null
    throw new Error(body?.message ?? `HTTP ${response.status}`)
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    const parsed = parseEvents(pending + value)
    pending = parsed.rest
    for (const { event, data } of parsed.events) {
      if (event === 'status') onStatus(JSON.parse(data) as SongStatus)
      else if (event === 'done') return JSON.parse(data) as GeneratedSong
      else if (event === 'failed') throw new Error((JSON.parse(data) as { message?: string }).message ?? 'song generation failed')
    }
  }
  throw new Error('the server stopped before the song was ready')
}

/** A line from the announcer. `audioUrl` is where its voice can be fetched, when it has one. */
export interface Commentary {
  text: string
  audioUrl: string | null
  /** True when the line is a built-in one, because the language model could not write it. */
  fallback: boolean
}

async function askAnnouncer(body: unknown): Promise<Commentary | null> {
  try {
    const response = await fetch('/api/commentary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return null
    const reply = (await response.json()) as { text?: string; audioUrl?: string | null; fallback?: boolean }
    return reply.text ? { text: reply.text, audioUrl: reply.audioUrl ?? null, fallback: reply.fallback === true } : null
  } catch {
    return null
  }
}

/** One line about the run, or null when the server has no announcer or cannot be reached. */
export function fetchCommentary(title: string, summary: Summary): Promise<Commentary | null> {
  return askAnnouncer({ title, summary })
}

/** A short line for the whole room: someone has just taken first place. */
export function fetchLeaderLine(): Promise<Commentary | null> {
  return askAnnouncer({ event: 'newLeader' })
}
