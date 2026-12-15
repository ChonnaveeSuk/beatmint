import { describe, expect, it } from 'vitest'
import { type Mirror, isMirrored, nextPollMs, shownMirrors, solanaTxUrl } from './solana'

const devnet = { cluster: 'devnet', explorerUrl: 'https://solscan.io/', address: '8j6mx4JGTEQt5T2uNeHoVQSAgmNJ81jtYm9ttkn2fKVp' }

function mirror(event: Mirror['event'], kubTx: string, status: Mirror['status'] = 'confirmed'): Mirror {
  return { event, kubTx, levelId: 7, status, signature: status === 'confirmed' ? `sig-${kubTx}` : null }
}

describe('solanaTxUrl', () => {
  it('names the cluster, so a devnet transaction is not looked for on mainnet', () => {
    expect(solanaTxUrl(devnet, '5abc')).toBe('https://solscan.io/tx/5abc?cluster=devnet')
  })
  it('leaves the cluster out on mainnet', () => {
    expect(solanaTxUrl({ ...devnet, cluster: 'mainnet-beta', explorerUrl: 'https://solscan.io' }, '5abc')).toBe('https://solscan.io/tx/5abc')
  })
})

describe('shownMirrors', () => {
  it('shows everything while there is little', () => {
    const all = [mirror('mint', '0x1'), mirror('close', '0x2')]
    expect(shownMirrors(all)).toEqual(all)
  })
  it('keeps the mint and the newest closed rounds of a level with many', () => {
    const all = [mirror('mint', '0x1'), ...['0x2', '0x3', '0x4', '0x5', '0x6'].map((tx) => mirror('close', tx))]
    expect(shownMirrors(all).map((entry) => entry.kubTx)).toEqual(['0x1', '0x4', '0x5', '0x6'])
  })
  it('shows the newest of a level whose mint was never mirrored', () => {
    const all = ['0x2', '0x3', '0x4', '0x5', '0x6'].map((tx) => mirror('close', tx))
    expect(shownMirrors(all).map((entry) => entry.kubTx)).toEqual(['0x3', '0x4', '0x5', '0x6'])
  })
})

describe('nextPollMs', () => {
  it('looks again soon only while a memo is on its way', () => {
    expect(nextPollMs([mirror('mint', '0x1'), mirror('close', '0x2', 'pending')])).toBe(3000)
    expect(nextPollMs([mirror('mint', '0x1'), mirror('close', '0x2', 'failed')])).toBe(30_000)
    expect(nextPollMs([])).toBe(30_000)
  })
})

describe('isMirrored', () => {
  it('is the mint and the closed round, nothing a player does', () => {
    expect(['mint', 'closeRound', 'payToPlay', 'submitScore', 'claimPrize', 'faucet', 'approve'].filter(isMirrored)).toEqual(['mint', 'closeRound'])
  })
})
