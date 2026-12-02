import { describe, expect, it } from 'vitest'
import { hashTypedData, recoverTypedDataAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { logHash, scoreClaimTypedData } from './claim'

const deployment = { chainId: 31337, vault: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' } as const
const log = [
  { tMs: -120, lane: 0 },
  { tMs: 1000, lane: 3 },
  { tMs: 65536, lane: 2 },
]

// The same vector is checked on the server in signer.rs.
describe('score claim', () => {
  it('hashes the log the way the server does', () => {
    expect(logHash(log)).toBe('0x452bb5c9c798ca7781eb8b60cd98702e6b0764a887f1f50110626a6df142f605')
    expect(logHash([])).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
  })

  it('builds the typed data the server expects', () => {
    expect(hashTypedData(scoreClaimTypedData(deployment, 7, 3, log))).toBe('0x85196aef5febc731ca4ae9c0c73adb03eabe4dfcace80772852053be708369a5')
  })

  it('is tied to the play, the level and every press', async () => {
    const account = privateKeyToAccount('0x0000000000000000000000000000000000000000000000000000000000a11ce0')
    const signature = await account.signTypedData(scoreClaimTypedData(deployment, 7, 3, log))
    const signerOf = (playId: number, levelId: number, presses: typeof log) => recoverTypedDataAddress({ ...scoreClaimTypedData(deployment, playId, levelId, presses), signature })
    expect(await signerOf(7, 3, log)).toBe(account.address)
    expect(await signerOf(8, 3, log)).not.toBe(account.address)
    expect(await signerOf(7, 4, log)).not.toBe(account.address)
    expect(await signerOf(7, 3, [...log.slice(0, 2), { tMs: 65537, lane: 2 }])).not.toBe(account.address)
    expect(await signerOf(7, 3, [log[1], log[0], log[2]])).not.toBe(account.address)
  })

  it('refuses presses the server could not read', () => {
    expect(() => logHash([{ tMs: 1.5, lane: 0 }])).toThrow()
    expect(() => logHash([{ tMs: 2 ** 31, lane: 0 }])).toThrow()
    expect(() => logHash([{ tMs: 0, lane: 256 }])).toThrow()
  })
})
