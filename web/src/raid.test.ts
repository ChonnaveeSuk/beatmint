import { describe, expect, it } from 'vitest'
import { RAID_POLL_MS, RAID_STREAM_WAIT_MS, type RaidFeed, type RaidIo, type RaidView, halfGone, parseRaid, raidCue, watchRaid } from './raid'

const raid = (over: Partial<RaidView> = {}): RaidView => ({ levelId: 1, round: 1, maxHp: 1000, damage: 0, hp: 1000, defeated: false, players: 0, plays: 0, top: [], seq: 0, hash: '0xabc', title: 'Night Drive', boss: null, ...over })

describe('parseRaid', () => {
  it('reads a raid and refuses anything else', () => {
    expect(parseRaid(raid({ damage: 300, hp: 700 }))?.hp).toBe(700)
    for (const broken of [null, {}, 'x', { ...raid(), maxHp: 0 }, { ...raid(), hp: -1 }, { ...raid(), top: 'none' }, { ...raid(), hash: 5 }]) expect(parseRaid(broken)).toBeNull()
  })

  it('drops fighters that are not fighters', () => {
    const parsed = parseRaid({ ...raid(), top: [{ player: '0xa', damage: 5, plays: 1 }, { player: 7 }, null] })
    expect(parsed?.top).toEqual([{ player: '0xa', damage: 5, plays: 1 }])
  })
})

describe('raidCue', () => {
  it('says nothing on the first view, even of a fight under way', () => {
    expect(raidCue(null, raid({ players: 3, damage: 800, hp: 200 }))).toBeNull()
  })

  it('opens when the first player joins, and only then', () => {
    expect(raidCue(raid(), raid({ players: 1, seq: 1 }))).toBe('opening')
    expect(raidCue(raid({ players: 1 }), raid({ players: 2 }))).toBeNull()
  })

  it('speaks once at half and once when the boss falls', () => {
    const early = raid({ players: 2, damage: 400, hp: 600 })
    const half = raid({ players: 2, damage: 500, hp: 500 })
    const late = raid({ players: 2, damage: 900, hp: 100 })
    const down = raid({ players: 2, damage: 1000, hp: 0, defeated: true })
    expect(halfGone(early)).toBe(false)
    expect(raidCue(early, half)).toBe('half')
    expect(raidCue(half, late)).toBeNull()
    expect(raidCue(late, down)).toBe('defeat')
    expect(raidCue(down, down)).toBeNull()
    // One big run that takes the boss from nearly full to nothing: its last word, not the half-way one.
    expect(raidCue(early, down)).toBe('defeat')
  })

  it('treats a new round as a new fight', () => {
    const down = raid({ players: 4, damage: 1000, hp: 0, defeated: true })
    expect(raidCue(down, raid({ round: 2 }))).toBeNull()
    expect(raidCue(down, raid({ round: 2, players: 1 }))).toBe('opening')
  })
})

/** A browser stand-in whose stream, answers and clock the test drives by hand. */
function fakeIo() {
  const timers: { run: () => void; at: number; id: number }[] = []
  let now = 0
  let nextId = 1
  const state = { opened: 0, closed: 0, gets: 0, answer: { status: 200, body: raid() as unknown }, onRaid: (() => {}) as (data: string) => void, onError: () => {} }
  const io: RaidIo = {
    open: (_url, onRaid, onError) => {
      state.opened++
      state.onRaid = onRaid
      state.onError = onError
      return () => void state.closed++
    },
    get: async () => {
      state.gets++
      return state.answer
    },
    setTimeout: (run, ms) => {
      timers.push({ run, at: now + ms, id: nextId })
      return nextId++
    },
    clearTimeout: (id) => {
      const index = timers.findIndex((timer) => timer.id === id)
      if (index >= 0) timers.splice(index, 1)
    },
  }
  const advance = async (ms: number) => {
    const until = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const due = timers[0]
      if (!due || due.at > until) break
      timers.shift()
      now = due.at
      due.run()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    }
    now = until
  }
  return { io, state, advance }
}

describe('watchRaid', () => {
  it('shows every event of the stream and never asks otherwise', async () => {
    const { io, state, advance } = fakeIo()
    const seen: (RaidView | null)[] = []
    const feeds: RaidFeed[] = []
    const stop = watchRaid(1, (view) => seen.push(view), (feed) => feeds.push(feed), io)
    state.onRaid(JSON.stringify(raid()))
    state.onRaid(JSON.stringify(raid({ seq: 1, players: 1 })))
    state.onRaid('not json')
    await advance(RAID_STREAM_WAIT_MS * 3)
    expect(seen.map((view) => view?.seq)).toEqual([0, 1])
    expect(feeds).toEqual(['stream'])
    expect(state.gets).toBe(0)
    stop()
    expect(state.closed).toBe(1)
  })

  it('asks once a second when the stream fails', async () => {
    const { io, state, advance } = fakeIo()
    const seen: (RaidView | null)[] = []
    const feeds: RaidFeed[] = []
    const stop = watchRaid(1, (view) => seen.push(view), (feed) => feeds.push(feed), io)
    state.onError()
    await advance(0)
    await Promise.resolve()
    expect(state.closed).toBe(1)
    state.answer = { status: 200, body: raid({ seq: 2, damage: 100, hp: 900 }) }
    await advance(RAID_POLL_MS * 3)
    expect(state.gets).toBe(4)
    expect(feeds.at(-1)).toBe('poll')
    expect(seen.at(-1)?.damage).toBe(100)
    stop()
    await advance(RAID_POLL_MS * 3)
    expect(state.gets).toBe(4)
  })

  it('asks instead when a proxy holds the stream back, and never shows an older state', async () => {
    const { io, state, advance } = fakeIo()
    const seen: (RaidView | null)[] = []
    watchRaid(1, (view) => seen.push(view), undefined, io)
    state.answer = { status: 200, body: raid({ seq: 5 }) }
    await advance(RAID_STREAM_WAIT_MS)
    await Promise.resolve()
    expect(state.closed).toBe(1)
    expect(seen.at(-1)?.seq).toBe(5)
    state.answer = { status: 200, body: raid({ seq: 3 }) }
    await advance(RAID_POLL_MS)
    expect(seen.map((view) => view?.seq)).toEqual([5])
    // A new round starts counting again and is shown.
    state.answer = { status: 200, body: raid({ round: 2, seq: 0 }) }
    await advance(RAID_POLL_MS)
    expect(seen.at(-1)?.round).toBe(2)
  })

  it('reports no raid when the server has none', async () => {
    const { io, state, advance } = fakeIo()
    const seen: (RaidView | null)[] = []
    const feeds: RaidFeed[] = []
    watchRaid(1, (view) => seen.push(view), (feed) => feeds.push(feed), io)
    state.answer = { status: 404, body: { error: 'boss_mode_off' } }
    state.onError()
    await advance(10)
    await Promise.resolve()
    expect(seen).toEqual([null])
    expect(feeds).toEqual(['off'])
  })
})
