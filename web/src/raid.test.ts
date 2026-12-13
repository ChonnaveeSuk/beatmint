import { describe, expect, it } from 'vitest'
import { RAID_POLL_MS, RAID_STREAM_WAIT_MS, type RaidFeed, type RaidIo, type RaidView, bossOf, halfGone, lastTier, parseRaid, raidCue, watchRaid } from './raid'

const raid = (over: Partial<RaidView> = {}): RaidView => ({ levelId: 1, round: 1, tier: 1, tiers: 1, form: 1, maxHp: 1000, damage: 0, hp: 1000, defeated: false, players: 0, plays: 0, top: [], rush: null, seq: 0, hash: '0xabc', title: 'Night Drive', boss: null, ...over })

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

describe('Boss Rush in the raid', () => {
  const lines = { opening: 'มาเลย', half: 'โอ๊ย', victory: 'ข้าชนะ', defeat: 'ยอมแล้ว' }
  const boss = { name: 'เจ้าบีต', personality: 'ขี้แกล้ง', lines, forms: [{ name: 'เจ้าบีต ร่างคลั่ง', personality: 'โกรธ', lines }, { name: 'เจ้าบีต ร่างสุดท้าย', personality: 'สวมมงกุฎ', lines }] }

  it('reads the tier and the form, and a server without them is one boss as before', () => {
    const parsed = parseRaid({ ...raid(), tier: 2, tiers: 3, form: 2, rush: [{ player: '0xa', damage: 9, plays: 2 }, { player: 1 }] })
    expect([parsed?.tier, parsed?.tiers, parsed?.form]).toEqual([2, 3, 2])
    expect(parsed?.rush).toEqual([{ player: '0xa', damage: 9, plays: 2 }])
    const old = parseRaid({ levelId: 1, round: 4, maxHp: 10, damage: 0, hp: 10, players: 0, plays: 0, seq: 0, hash: '0x1', top: [] })
    expect([old?.tier, old?.tiers, old?.form, old?.rush]).toEqual([1, 1, 1, null])
    // Nonsense is the first form of a one-form rush, not a crash.
    const odd = parseRaid({ ...raid(), tier: 9, tiers: 3, form: 7 })
    expect([odd?.tier, odd?.form]).toEqual([1, 1])
  })

  it('shows the form this round fights', () => {
    expect(bossOf(raid({ boss, form: 1 }))?.name).toBe('เจ้าบีต')
    expect(bossOf(raid({ boss, form: 2 }))?.name).toBe('เจ้าบีต ร่างคลั่ง')
    expect(bossOf(raid({ boss, form: 3 }))?.personality).toBe('สวมมงกุฎ')
    // A boss with no forms (an older server) is itself in every round.
    expect(bossOf(raid({ boss: { name: 'เก่า', personality: '', lines }, form: 3 }))?.name).toBe('เก่า')
    expect(bossOf(raid())).toBeNull()
    expect([lastTier(raid({ tier: 3, tiers: 3 })), lastTier(raid({ tier: 2, tiers: 3 })), lastTier(raid({ tier: 1, tiers: 1 }))]).toEqual([true, false, false])
  })

  it('a new form says its opening line as soon as it appears, and not again when its first player joins', () => {
    const said = new Set<string>()
    const down = raid({ round: 0, tier: 1, tiers: 3, players: 4, damage: 1000, hp: 0, defeated: true })
    const next = raid({ round: 1, tier: 2, tiers: 3, form: 2, maxHp: 1500, hp: 1500 })
    expect(raidCue(down, next, said)).toBe('opening')
    expect(raidCue(next, { ...next, players: 1, seq: 1 }, said)).toBeNull()
    // Its half-way line and its fall are still said, once each.
    const half = { ...next, players: 1, damage: 800, hp: 700, seq: 2 }
    expect(raidCue({ ...next, players: 1 }, half, said)).toBe('half')
    const fallen = { ...half, damage: 1500, hp: 0, defeated: true, seq: 3 }
    expect(raidCue(half, fallen, said)).toBe('defeat')
    expect(raidCue(half, fallen, said)).toBeNull()
    // A raid of one form waits for a player, as it always did.
    expect(raidCue(raid({ round: 0, defeated: true, damage: 1000, hp: 0 }), raid({ round: 1 }))).toBeNull()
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
