import { describe, expect, it } from 'vitest'
import { MIN_PRIORITY_FEE, feesFor, withMargin } from './fees'

const GWEI = 1_000_000_000n

describe('withMargin', () => {
  it('adds 20%', () => {
    expect(withMargin(30n * GWEI)).toBe(36n * GWEI)
  })

  it('rounds up, so tiny prices still gain', () => {
    expect(withMargin(1n)).toBe(2n)
    expect(withMargin(0n)).toBe(0n)
  })

  it('stays exact for very large values', () => {
    expect(withMargin(10n ** 30n)).toBe(12n * 10n ** 29n)
  })
})

describe('feesFor: legacy', () => {
  it('prices a chain without a base fee 20% above eth_gasPrice', () => {
    expect(feesFor({ gasPrice: 5n * GWEI })).toEqual({ type: 'legacy', gasPrice: 6n * GWEI })
    expect(feesFor({ gasPrice: 5n * GWEI, baseFeePerGas: null })).toEqual({ type: 'legacy', gasPrice: 6n * GWEI })
  })

  it('can be forced on a chain that has a base fee', () => {
    // KUB testnet after Zurich: gas price equals the base fee.
    const fees = feesFor({ gasPrice: 30n * GWEI, baseFeePerGas: 30n * GWEI }, 'legacy')
    expect(fees).toEqual({ type: 'legacy', gasPrice: 36n * GWEI })
  })

  it('never offers less than the base fee, even if eth_gasPrice lags behind it', () => {
    const fees = feesFor({ gasPrice: 20n * GWEI, baseFeePerGas: 30n * GWEI }, 'legacy')
    expect(fees).toEqual({ type: 'legacy', gasPrice: 36n * GWEI })
  })

  it('survives the base fee rising by the largest single-block step (12.5%)', () => {
    const fees = feesFor({ gasPrice: 30n * GWEI, baseFeePerGas: 30n * GWEI }, 'legacy')
    const nextBaseFee = (30n * GWEI * 1125n) / 1000n
    expect(fees.type === 'legacy' && fees.gasPrice >= nextBaseFee).toBe(true)
  })
})

describe('feesFor: EIP-1559', () => {
  it('caps at 120% of the base fee plus the tip', () => {
    const fees = feesFor({ gasPrice: 32n * GWEI, baseFeePerGas: 30n * GWEI, priorityFee: 2n * GWEI })
    expect(fees).toEqual({ type: 'eip1559', maxFeePerGas: 38n * GWEI, maxPriorityFeePerGas: 2n * GWEI })
  })

  it('derives the tip from eth_gasPrice when the RPC has no priority-fee method', () => {
    const fees = feesFor({ gasPrice: 33n * GWEI, baseFeePerGas: 30n * GWEI })
    expect(fees).toEqual({ type: 'eip1559', maxFeePerGas: 39n * GWEI, maxPriorityFeePerGas: 3n * GWEI })
  })

  it('offers at least the minimum tip when the chain suggests none', () => {
    const fees = feesFor({ gasPrice: 30n * GWEI, baseFeePerGas: 30n * GWEI, priorityFee: 0n })
    expect(fees).toEqual({ type: 'eip1559', maxFeePerGas: 36n * GWEI + MIN_PRIORITY_FEE, maxPriorityFeePerGas: MIN_PRIORITY_FEE })
  })

  it('keeps the tip within the cap, as the protocol requires', () => {
    for (const baseFee of [0n, 1n, 7n, 30n * GWEI]) {
      const fees = feesFor({ gasPrice: baseFee, baseFeePerGas: baseFee })
      expect(fees.type).toBe('eip1559')
      if (fees.type === 'eip1559') expect(fees.maxFeePerGas).toBeGreaterThanOrEqual(fees.maxPriorityFeePerGas)
    }
  })

  it('still clears, tip included, after the base fee rises by the largest single-block step', () => {
    const fees = feesFor({ gasPrice: 30n * GWEI, baseFeePerGas: 30n * GWEI })
    const nextBaseFee = (30n * GWEI * 1125n) / 1000n
    expect(fees.type === 'eip1559' && fees.maxFeePerGas >= nextBaseFee + fees.maxPriorityFeePerGas).toBe(true)
  })
})
