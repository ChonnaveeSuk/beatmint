import { createContext, useCallback, useContext, useState } from 'react'
import type { Config } from 'wagmi'
import { getGasPrice, simulateContract, waitForTransactionReceipt, writeContract } from 'wagmi/actions'
import type { Abi, TransactionReceipt } from 'viem'
import type { ChainInfo } from './api'
import { explainError } from './format'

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

export type TxState =
  | { phase: 'idle' }
  | { phase: 'wallet'; label: string }
  | { phase: 'pending'; label: string; hash: Address }
  | { phase: 'success'; label: string; hash: Address }
  | { phase: 'failed'; label: string; message: string; hash?: Address }

export interface TxRequest {
  /** Shown while the transaction is in flight, e.g. "จ่ายค่าเล่น". */
  label: string
  address: Address
  abi: Abi
  functionName: string
  args?: readonly unknown[]
}

/**
 * Sends one transaction at a time and tracks it from the wallet prompt to the receipt.
 * KUB has no EIP-1559, so every transaction is `legacy` with the gas price the RPC reports.
 */
export function useTx(): { state: TxState; busy: boolean; send: (request: TxRequest) => Promise<TransactionReceipt | null>; reset: () => void } {
  const { config, info, account } = useWallet()
  const [state, setState] = useState<TxState>({ phase: 'idle' })

  const send = useCallback(
    async (request: TxRequest): Promise<TransactionReceipt | null> => {
      const { label } = request
      let hash: Address | undefined
      try {
        if (!account) throw new Error('ยังไม่ได้เชื่อม wallet')
        setState({ phase: 'wallet', label })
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
        const gasPrice = await getGasPrice(config, { chainId: info.chainId })
        hash = await writeContract(config, { ...call, type: 'legacy', gasPrice })
        setState({ phase: 'pending', label, hash })
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: info.chainId })
        if (receipt.status !== 'success') throw new Error('transaction ถูก revert บน chain')
        setState({ phase: 'success', label, hash })
        return receipt
      } catch (reason) {
        setState({ phase: 'failed', label, message: explainError(reason), hash })
        return null
      }
    },
    [config, info.chainId, account],
  )

  const busy = state.phase === 'wallet' || state.phase === 'pending'
  return { state, busy, send, reset: useCallback(() => setState({ phase: 'idle' }), []) }
}
