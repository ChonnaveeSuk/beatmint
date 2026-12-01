import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { type Config, createConfig, http } from 'wagmi'
import { connect, disconnect, getAccount, reconnect, switchChain, watchAccount } from 'wagmi/actions'
import { injected, mock } from 'wagmi/connectors'
import { defineChain } from 'viem'
import type { ChainInfo } from './api'
import { explainError } from './format'
import { ANVIL_CHAIN_ID, type Address, DEV_ACCOUNTS, type Wallet, WalletContext } from './wallet'

function buildConfig(info: ChainInfo): Config {
  const local = info.chainId === ANVIL_CHAIN_ID
  const chain = defineChain({
    id: info.chainId,
    name: local ? 'Anvil (local)' : 'KUB Testnet',
    nativeCurrency: { name: 'KUB', symbol: local ? 'ETH' : 'tKUB', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
    blockExplorers: info.explorerUrl ? { default: { name: 'KubScan', url: info.explorerUrl } } : undefined,
  })
  return createConfig({
    chains: [chain],
    connectors: local ? [injected(), mock({ accounts: DEV_ACCOUNTS })] : [injected()],
    transports: { [chain.id]: http(info.rpcUrl) },
  })
}

/** One wallet configuration per deployment for the life of the page: rebuilding it would drop the connection. */
const configs = new Map<string, Config>()

function configFor(info: ChainInfo): Config {
  const key = `${info.chainId}:${info.rpcUrl}`
  let config = configs.get(key)
  if (!config) {
    configs.set(key, (config = buildConfig(info)))
    // Once per page load: restores a browser wallet that was connected before. Running it
    // again later would drop a connection that cannot be restored (the anvil test wallet).
    void reconnect(config).catch(() => undefined)
  }
  return config
}

export function ChainProvider({ info, children }: { info: ChainInfo; children: ReactNode }) {
  const config = configFor(info)
  const [connection, setConnection] = useState(() => getAccount(config))
  const [chosen, setChosen] = useState<Address | undefined>()
  const [error, setError] = useState('')

  useEffect(() => {
    return watchAccount(config, { onChange: setConnection })
  }, [config])

  const accounts = connection.addresses ?? []
  const account = chosen && accounts.includes(chosen) ? chosen : connection.address

  const attempt = useCallback(async (action: () => Promise<unknown>) => {
    setError('')
    try {
      await action()
    } catch (reason) {
      setError(explainError(reason))
    }
  }, [])

  const wallet: Wallet = {
    info,
    config,
    account,
    accounts,
    wrongChain: connection.status === 'connected' && connection.chainId !== info.chainId,
    devWallet: info.chainId === ANVIL_CHAIN_ID,
    hasInjected: typeof window !== 'undefined' && 'ethereum' in window,
    connectInjected: () => attempt(() => connect(config, { connector: config.connectors[0], chainId: info.chainId })),
    connectDev: () => attempt(() => connect(config, { connector: config.connectors[1], chainId: info.chainId })),
    disconnect: () => attempt(() => disconnect(config)),
    selectAccount: setChosen,
    switchToChain: () => attempt(() => switchChain(config, { chainId: info.chainId })),
    error,
  }
  return <WalletContext.Provider value={wallet}>{children}</WalletContext.Provider>
}
