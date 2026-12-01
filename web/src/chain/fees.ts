/**
 * Transaction fees with head-room. KUB's RPC reports a gas price equal to the current base
 * fee, so a transaction priced at exactly that stalls as soon as the base fee ticks up.
 * Every transaction therefore offers 20% more than the chain asked for.
 */

export const FEE_MARGIN_PERCENT = 20n
/** Smallest tip offered on EIP-1559 chains; block producers commonly ignore anything lower. */
export const MIN_PRIORITY_FEE = 1_000_000_000n

/** What the chain reported just before sending. */
export interface FeeReadings {
  /** `eth_gasPrice`. */
  gasPrice: bigint
  /** `baseFeePerGas` of the latest block; null or undefined on chains without EIP-1559. */
  baseFeePerGas?: bigint | null
  /** `eth_maxPriorityFeePerGas`, when the RPC offers it. */
  priorityFee?: bigint | null
}

export type TxFees =
  | { type: 'legacy'; gasPrice: bigint }
  | { type: 'eip1559'; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

/** `auto` uses EIP-1559 where the chain has a base fee; `legacy` forces the old format. */
export type FeeMode = 'auto' | 'legacy'

export function withMargin(value: bigint): bigint {
  // Rounded up, so even a 1 wei price gains something.
  return (value * (100n + FEE_MARGIN_PERCENT) + 99n) / 100n
}

export function feesFor(readings: FeeReadings, mode: FeeMode = 'auto'): TxFees {
  const baseFee = readings.baseFeePerGas
  if (mode === 'legacy' || baseFee === null || baseFee === undefined) {
    // On a chain with a base fee, a legacy price below it is never mined.
    const floor = baseFee !== null && baseFee !== undefined && baseFee > readings.gasPrice ? baseFee : readings.gasPrice
    return { type: 'legacy', gasPrice: withMargin(floor) }
  }
  const suggested = readings.priorityFee ?? (readings.gasPrice > baseFee ? readings.gasPrice - baseFee : 0n)
  const maxPriorityFeePerGas = suggested > MIN_PRIORITY_FEE ? suggested : MIN_PRIORITY_FEE
  // The cap covers a 20% rise of the base fee plus the tip; only base fee + tip is actually charged.
  return { type: 'eip1559', maxFeePerGas: withMargin(baseFee) + maxPriorityFeePerGas, maxPriorityFeePerGas }
}
