import { createContext, useCallback, useContext, useState } from 'react'
import type { Config } from 'wagmi'
import { getBlock, getGasPrice, getPublicClient, getTransactionReceipt, simulateContract, waitForTransactionReceipt, writeContract } from 'wagmi/actions'
import type { Abi, TransactionReceipt } from 'viem'
import type { Burner } from './guest'
import type { ChainInfo } from './api'
import { type FeeMode, type TxFees, feesFor } from './fees'
import { gasCoin, explainError } from './format'
import { askUntil } from './retry'
import { isMirrored, reportKubTx } from './solana'

export type Address = `0x${string}`

export const ANVIL_CHAIN_ID = 31337
/** Anvil's public test accounts 1-3 (addresses only; anvil itself signs for them). */
export const DEV_ACCOUNTS: [Address, ...Address[]] = [
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
]

export interface Wallet {
  info: ChainInfo
  config: Config
  /** The address transactions are sent from; undefined until a wallet is connected. */
  account: Address | undefined
  accounts: readonly Address[]
  /** Set while playing as a guest: `account` is this throwaway wallet and the relayer sends its transactions. */
  guest: Burner | null
  /** True when the wallet is on a different network than the contracts. */
  wrongChain: boolean
  /** Local anvil only: test accounts are offered instead of a browser wallet. */
  devWallet: boolean
  hasInjected: boolean
  connectInjected: () => Promise<void>
  connectDev: () => Promise<void>
  disconnect: () => Promise<void>
  selectAccount: (account: Address) => void
  switchToChain: () => Promise<void>
  error: string
}

export const WalletContext = createContext<Wallet | null>(null)

export function useWallet(): Wallet {
  const wallet = useContext(WalletContext)
  if (!wallet) throw new Error('useWallet needs a ChainProvider above it')
  return wallet
}

/** Reads what the chain is charging right now and turns it into padded fees for one transaction. */
export async function currentFees(config: Config, chainId: number, mode: FeeMode): Promise<TxFees> {
  const [gasPrice, block, priorityFee] = await Promise.all([
    getGasPrice(config, { chainId }),
    getBlock(config, { chainId }),
    // Not every RPC has this method; the gas price then stands in for it.
    getPublicClient(config, { chainId })
      ?.request({ method: 'eth_maxPriorityFeePerGas' })
      .then((hex) => BigInt(hex))
      .catch(() => null) ?? null,
  ])
  return feesFor({ gasPrice, baseFeePerGas: block.baseFeePerGas, priorityFee }, mode)
}

export type TxState =
  | { phase: 'idle' }
  | { phase: 'wallet'; label: string }
  | { phase: 'pending'; label: string; hash: Address }
  | { phase: 'success'; label: string; hash?: Address }
  | { phase: 'failed'; label: string; message: string; hash?: Address }

export interface TxRequest {
  /** Shown while the transaction is in flight, e.g. "จ่ายค่าเล่น". */
  label: string
  address: Address
  abi: Abi
  functionName: string
  args?: readonly unknown[]
  /**
   * How a guest does the same thing: sign what is needed and hand it to the relayer, which
   * answers once the transaction is mined. Without it, guests cannot do this action.
   */
  relay?: (guest: Burner) => Promise<{ txHash?: Address }>
}

/**
 * Sends one transaction at a time and tracks it from the wallet prompt to the receipt.
 * Fees are read from the chain just before sending and padded by 20% (see fees.ts).
 */
export function useTx(): { state: TxState; busy: boolean; send: (request: TxRequest) => Promise<TransactionReceipt | null>; reset: () => void } {
  const { config, info, account, guest } = useWallet()
  const [state, setState] = useState<TxState>({ phase: 'idle' })

  const send = useCallback(
    async (request: TxRequest): Promise<TransactionReceipt | null> => {
      const { label } = request
      let hash: Address | undefined
      try {
        if (!account) throw new Error('ยังไม่ได้เชื่อม wallet')
        setState({ phase: 'wallet', label })
        if (guest) {
          if (!request.relay) throw new Error(`guest ทำรายการนี้ไม่ได้ ต้องเชื่อม wallet ที่มี ${gasCoin(info.chainId)}`)
          const relayed = await request.relay(guest)
          hash = relayed.txHash
          // The server answers only once the transaction is mined and has succeeded, so it
          // is done whatever this browser's RPC says. The receipt is only wanted for its
          // logs: the node asked here may not know the transaction yet, or may be limiting
          // requests, so it is asked quietly a few times and never shown as a failure.
          setState({ phase: 'success', label, hash })
          const settled = hash
          const receipt = settled ? await askUntil(() => getTransactionReceipt(config, { hash: settled, chainId: info.chainId }), 6_000, 1_500) : null
          return receipt ?? ({ status: 'success', transactionHash: hash, logs: [] } as unknown as TransactionReceipt)
        }
        const call = {
          address: request.address,
          abi: request.abi,
          functionName: request.functionName,
          args: request.args ?? [],
          account,
          chainId: info.chainId,
        }
        // Dry run first: a revert shows its reason here instead of costing gas.
        await simulateContract(config, call)
        const fees = await currentFees(config, info.chainId, info.txType)
        hash = await writeContract(config, { ...call, ...fees })
        setState({ phase: 'pending', label, hash })
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: info.chainId })
        if (receipt.status !== 'success') throw new Error('transaction ถูก revert บน chain')
        setState({ phase: 'success', label, hash })
        // With the cross-chain mirror on, the server is told of a mint or a closed round sent
        // from this wallet. Not waited for: the transaction on KUB is done either way.
        if (info.solana && isMirrored(request.functionName)) void reportKubTx(hash)
        return receipt
      } catch (reason) {
        setState({ phase: 'failed', label, message: explainError(reason), hash })
        return null
      }
    },
    [config, info.chainId, info.txType, info.solana, account, guest],
  )

  const busy = state.phase === 'wallet' || state.phase === 'pending'
  return { state, busy, send, reset: useCallback(() => setState({ phase: 'idle' }), []) }
}
