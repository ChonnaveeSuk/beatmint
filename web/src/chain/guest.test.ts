import { describe, expect, it } from 'vitest'
import { hashTypedData, recoverTypedDataAddress } from 'viem'
import type { ChainInfo } from './api'
import { guestAddress, loadBurner, permitTypedData, playTypedData, signPermit, signPlay, splitSignature } from './guest'

const info = {
  chainId: 25925,
  rpcUrl: '',
  explorerUrl: '',
  usdt: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  levels: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
  vault: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0',
  scoreSigner: null,
  relayer: null,
  publicBaseUrl: null,
  mintBlocked: null,
  hostMinter: null,
  hostOpen: true,
  solana: null,
  txType: 'legacy',
} satisfies ChainInfo

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), data }
}

describe('loadBurner', () => {
  it('makes a wallet once and returns the same one afterwards', () => {
    const store = memoryStore()
    const first = loadBurner(store)
    const second = loadBurner(store)
    expect(first?.address).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(second).toEqual(first)
    expect(store.data.size).toBe(1)
  })

  it('gives different browsers different wallets', () => {
    expect(loadBurner(memoryStore())?.address).not.toBe(loadBurner(memoryStore())?.address)
  })

  it('replaces a damaged stored key instead of failing', () => {
    const store = memoryStore({ 'beatmint.guest.key': 'garbage' })
    expect(loadBurner(store)?.privateKey).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('returns null when storage is blocked', () => {
    const blocked = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => undefined,
    }
    expect(loadBurner(blocked)).toBeNull()
    expect(loadBurner(undefined)).toBeNull()
  })
})

describe('guest signatures', () => {
  // Anvil's public test key 1; the digest below is what ArcadeVault.hashPlay returns for the same inputs.
  const burner = { privateKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' } as const

  it('signs a play that recovers to the guest', async () => {
    const signature = await signPlay(burner, info, 3, 0n, 1_800_000_000n)
    const signer = await recoverTypedDataAddress({ ...playTypedData(info, burner.address, 3, 0n, 1_800_000_000n), signature })
    expect(signer).toBe(burner.address)
  })

  it('binds the play to level, nonce, deadline, vault and chain', () => {
    const base = hashTypedData(playTypedData(info, burner.address, 3, 0n, 1_800_000_000n))
    const others = [
      playTypedData(info, burner.address, 4, 0n, 1_800_000_000n),
      playTypedData(info, burner.address, 3, 1n, 1_800_000_000n),
      playTypedData(info, burner.address, 3, 0n, 1_800_000_001n),
      playTypedData({ ...info, vault: info.levels }, burner.address, 3, 0n, 1_800_000_000n),
      playTypedData({ ...info, chainId: 96 }, burner.address, 3, 0n, 1_800_000_000n),
    ]
    for (const other of others) expect(hashTypedData(other)).not.toBe(base)
  })

  it('a permit always names the vault as spender, for the full amount', async () => {
    const data = permitTypedData(info, burner.address, 0n, 1_800_000_000n)
    expect(data.message.spender).toBe(info.vault)
    expect(data.domain.verifyingContract).toBe(info.usdt)
    const permit = await signPermit(burner, info, 0n, 1_800_000_000n)
    expect(permit.deadline).toBe(1_800_000_000)
    expect([27, 28]).toContain(permit.v)
    expect(permit.r).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('splits signatures and rejects malformed ones', () => {
    const signature = `0x${'11'.repeat(32)}${'22'.repeat(32)}01` as const
    expect(splitSignature(signature)).toEqual({ r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 28 })
    expect(() => splitSignature('0x1234')).toThrow()
  })
})

describe('guestAddress', () => {
  it('is the address of the wallet this browser already has, and never makes one', () => {
    const store = memoryStore()
    expect(guestAddress(store)).toBeNull()
    expect(store.getItem('beatmint.guest.key')).toBeNull()
    const burner = loadBurner(store)
    expect(guestAddress(store)).toBe(burner?.address)
    expect(guestAddress(undefined)).toBeNull()
  })
})
