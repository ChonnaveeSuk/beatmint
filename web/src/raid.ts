/**
 * The shared boss fight of a level's round, as the server reports it. The server adds
 * damage only from runs it replayed itself; this file only reads and shows the result.
 */
import type { BossData, BossLine } from './boss'

export interface RaidFighter {
  player: string
  damage: number
  plays: number
}

export interface RaidView {
  levelId: number
  round: number
  maxHp: number
  damage: number
  hp: number
  defeated: boolean
  /** Everyone who has joined the fight in this round. */
  players: number
  /** Runs whose damage has been counted. */
  plays: number
  top: RaidFighter[]
  /** Goes up with every change. */
  seq: number
  hash: string
  title: string
  boss: BossData | null
}

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** A raid from a response body, or null when it is not one. */
export function parseRaid(body: unknown): RaidView | null {
  const raid = (body ?? {}) as Partial<RaidView>
  if (![raid.levelId, raid.round, raid.maxHp, raid.damage, raid.hp, raid.players, raid.plays, raid.seq].every(whole)) return null
  if (!raid.maxHp || typeof raid.hash !== 'string' || !Array.isArray(raid.top)) return null
  const top = raid.top.filter((fighter) => fighter && typeof fighter.player === 'string' && whole(fighter.damage) && whole(fighter.plays))
  return { ...(raid as RaidView), top, title: typeof raid.title === 'string' ? raid.title : '', boss: raid.boss ?? null, defeated: raid.defeated === true }
}

/** True once half of the shared hit points are gone. */
export function halfGone(raid: RaidView): boolean {
  return raid.damage * 2 >= raid.maxHp
}

/**
 * What the boss says on the big screen when the fight moves from `before` to `after`:
 * its opening line when the first player joins, once when half its hit points are gone,
 * and once when it falls. Null when nothing is to be said, which includes the first view of
 * a fight already under way: a screen opened late does not repeat old lines.
 */
export function raidCue(before: RaidView | null, after: RaidView): BossLine | null {
  if (!before) return null
  // A new round is a new fight: nobody has joined it yet as far as the last view goes.
  const was = before.round === after.round && before.levelId === after.levelId ? before : { ...after, players: 0, damage: 0, hp: after.maxHp, defeated: false }
  if (after.defeated && !was.defeated) return 'defeat'
  if (halfGone(after) && !halfGone(was) && !after.defeated) return 'half'
  if (after.players > 0 && was.players === 0) return 'opening'
  return null
}

/** How the screen is being kept up to date; shown small on the host screen. */
export type RaidFeed = 'stream' | 'poll' | 'off'

export const RAID_POLL_MS = 1000
/** A stream that has sent nothing by now is taken for one a proxy is holding back. */
export const RAID_STREAM_WAIT_MS = 4000

/** What `watchRaid` needs from the browser; replaced in tests. */
export interface RaidIo {
  /** Opens the event stream. `onRaid` gets each event's data; `onError` any failure. Returns how to close it. */
  open(url: string, onRaid: (data: string) => void, onError: () => void): () => void
  get(url: string): Promise<{ status: number; body: unknown }>
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

const browserIo: RaidIo = {
  open: (url, onRaid, onError) => {
    const source = new EventSource(url)
    source.addEventListener('raid', (event) => onRaid((event as MessageEvent<string>).data))
    source.onerror = onError
    return () => source.close()
  },
  get: async (url) => {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(4000) })
    return { status: response.status, body: await response.json().catch(() => null) }
  },
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}

/**
 * Keeps `onView` up to date with a level's raid. A server-sent event stream is tried first;
 * if it fails, or a proxy in between holds its events back, the state is asked for once a
 * second instead. `onView(null)` means the server has no raid for this level (boss mode is
 * off, or there is no such level); a moment of bad network changes nothing on screen.
 * Returns how to stop.
 */
export function watchRaid(levelId: number, onView: (raid: RaidView | null) => void, onFeed: (feed: RaidFeed) => void = () => {}, io: RaidIo = browserIo): () => void {
  const url = `/api/raid/${levelId}`
  let stopped = false
  let close: (() => void) | null = null
  let timer: unknown
  let lastSeq = -1
  let lastRound = -1
  const show = (body: unknown) => {
    const raid = parseRaid(body)
    // The stream and a late answer to a poll can cross: never go back to an older state.
    if (!raid || (raid.round === lastRound && raid.seq < lastSeq)) return
    lastSeq = raid.seq
    lastRound = raid.round
    onView(raid)
  }
  const poll = async () => {
    if (stopped) return
    try {
      const { status, body } = await io.get(url)
      if (stopped) return
      if (status === 404) {
        onFeed('off')
        onView(null)
      } else if (status === 200) {
        onFeed('poll')
        show(body)
      }
    } catch {
      // Offline for a moment: ask again.
    }
    if (!stopped) timer = io.setTimeout(() => void poll(), RAID_POLL_MS)
  }
  const fallBack = () => {
    if (stopped || !close) return
    close()
    close = null
    io.clearTimeout(timer)
    void poll()
  }
  let heard = false
  close = io.open(
    `${url}/events`,
    (data) => {
      if (stopped || !close) return
      if (!heard) {
        heard = true
        io.clearTimeout(timer)
        onFeed('stream')
      }
      try {
        show(JSON.parse(data))
      } catch {
        // Not JSON: ignore the event.
      }
    },
    fallBack,
  )
  timer = io.setTimeout(() => {
    if (!heard) fallBack()
  }, RAID_STREAM_WAIT_MS)
  return () => {
    stopped = true
    close?.()
    close = null
    io.clearTimeout(timer)
  }
}

/** Tells the server a paid play is starting, so the player counts as in the raid at once. Never throws. */
export async function joinRaid(playId: number): Promise<RaidView | null> {
  try {
    const response = await fetch('/api/raid/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ playId }), signal: AbortSignal.timeout(4000) })
    if (!response.ok) return null
    const raid = (await response.json()) as Partial<RaidView>
    return parseRaid({ hash: '', ...raid })
  } catch {
    return null
  }
}
