import { afterEach, describe, expect, it, vi } from 'vitest'
import { briefText, checkPasscode, hostHeaders, mintOnServer, passcodeAnswer, passcodeHeader } from './hostPasscode'

afterEach(() => vi.unstubAllGlobals())

describe('passcodeHeader', () => {
  it('leaves a plain passcode as it is, without the spaces around it', () => {
    expect(passcodeHeader('  open-sesame ')).toBe('open-sesame')
  })
  it('turns other letters into bytes a header can carry', () => {
    const header = passcodeHeader('รหัส')
    expect([...header].every((letter) => letter.charCodeAt(0) < 256)).toBe(true)
    expect(new TextDecoder().decode(Uint8Array.from(header, (letter) => letter.charCodeAt(0)))).toBe('รหัส')
  })
  it('sends no header when there is no passcode', () => {
    expect(hostHeaders(null)).toEqual({})
    expect(hostHeaders('abc')).toEqual({ 'x-host-passcode': 'abc' })
  })
})

describe('passcodeAnswer', () => {
  it('tells right from wrong, blocked and switched off', () => {
    expect(passcodeAnswer(204, null)).toEqual({ ok: true })
    expect(passcodeAnswer(401, { error: 'wrong_passcode' })).toMatchObject({ ok: false, reason: 'wrong' })
    const blocked = passcodeAnswer(429, { error: 'passcode_blocked', message: 'too many wrong passcodes; try again in 42 seconds' })
    expect(blocked).toMatchObject({ ok: false, reason: 'blocked' })
    expect(!blocked.ok && blocked.message).toContain('42')
    expect(passcodeAnswer(503, { error: 'host_off' })).toMatchObject({ ok: false, reason: 'off' })
    expect(passcodeAnswer(502, null)).toMatchObject({ ok: false, reason: 'unreachable' })
  })
})

describe('talking to the server', () => {
  it('sends the passcode in a header, never in the address or the body', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await checkPasscode('open-sesame')).toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/host/session')
    expect(init.headers).toEqual({ 'x-host-passcode': 'open-sesame' })
    expect(init.body).toBeUndefined()
  })
  it('a server that cannot be reached is not called a wrong passcode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    expect(await checkPasscode('x')).toMatchObject({ ok: false, reason: 'unreachable' })
  })
  it('a mint gives the level id, or the reason it failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ levelId: 7, txHash: '0x1' })))
    expect(await mintOnServer('0xabc')).toBe(7)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'would_fail', message: 'no gas' }, { status: 409 })))
    await expect(mintOnServer('0xabc')).rejects.toThrow('no gas')
  })
})

describe('briefText', () => {
  it('names the provider, its model and how long it took', () => {
    expect(briefText({ provider: 'Tencent', model: 'tencent/hy4-flash', seconds: 7.98 })).toBe('brief ล่าสุดเขียนโดย Tencent · tencent/hy4-flash · 8.0 วิ')
  })
  it('says so when no model answered', () => {
    expect(briefText({ provider: 'built-in', model: null, seconds: null })).toBe('brief ล่าสุด: ไม่มี LLM ตอบ ใช้ตัวสำรองในเครื่อง')
  })
  it('says who was passed over, and why', () => {
    expect(briefText({ provider: 'Claude', model: 'claude-haiku-5-5', seconds: 9.2, skipped: [{ provider: 'Tencent', why: 'มีตัวอักษรละตินในบทพูด' }] })).toBe(
      'brief ล่าสุดเขียนโดย Claude · claude-haiku-5-5 · 9.2 วิ · Tencent ถูกข้าม: มีตัวอักษรละตินในบทพูด',
    )
    expect(briefText({ provider: 'built-in', model: null, seconds: null, skipped: [{ provider: 'Tencent', why: 'ตอบไม่ทันเวลา' }] })).toBe('brief ล่าสุด: ไม่มี LLM ตอบ ใช้ตัวสำรองในเครื่อง · Tencent ถูกข้าม: ตอบไม่ทันเวลา')
  })
  it('says nothing before the first brief', () => {
    expect(briefText(null)).toBeNull()
  })
})
