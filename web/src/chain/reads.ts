import type { Config } from 'wagmi'
import { getBlock, readContract } from 'wagmi/actions'
import { levelsAbi, usdtAbi, vaultAbi } from './abi'
import { type ChainInfo, fetchMetadata } from './api'
import type { Address } from './wallet'

export interface Round {
  pool: bigint
  startedAt: bigint
  closed: boolean
  claimed: boolean
  winner: Address
}

export interface LevelSummary {
  id: number
  title: string
  creator: Address
  hash: Address
}

export interface LevelState extends LevelSummary {
  owner: Address
  fee: bigint
  minRoundDuration: bigint
  round: number
  current: Round
  board: readonly { player: Address; score: bigint }[]
  /** Closed rounds (most recent 20), newest first. */
  history: { round: number; info: Round }[]
  /** Latest block time, in seconds. */
  chainTime: bigint
}

const HISTORY = 20

export async function loadLevelSummary(config: Config, info: ChainInfo, id: number): Promise<LevelSummary | null> {
  const args = [BigInt(id)] as const
  const [creator, hash] = await Promise.all([
    readContract(config, { address: info.levels, abi: levelsAbi, functionName: 'creatorOf', args, chainId: info.chainId }),
    readContract(config, { address: info.levels, abi: levelsAbi, functionName: 'beatmapHashOf', args, chainId: info.chainId }),
  ])
  if (/^0x0+$/.test(creator)) return null
  const metadata = await fetchMetadata(hash).catch(() => null)
  return { id, creator, hash, title: metadata?.name ?? `Level #${id}` }
}

export async function loadLevels(config: Config, info: ChainInfo, limit = 30): Promise<LevelSummary[]> {
  const total = Number(await readContract(config, { address: info.levels, abi: levelsAbi, functionName: 'totalMinted', chainId: info.chainId }))
  const ids = Array.from({ length: Math.min(total, limit) }, (_, index) => total - index)
  const levels = await Promise.all(ids.map((id) => loadLevelSummary(config, info, id)))
  return levels.filter((level): level is LevelSummary => level !== null)
}

export async function loadLevel(config: Config, info: ChainInfo, id: number): Promise<LevelState | null> {
  const summary = await loadLevelSummary(config, info, id)
  if (!summary) return null
  const level = BigInt(id)
  const vault = { address: info.vault, abi: vaultAbi, chainId: info.chainId } as const
  const [owner, fee, minRoundDuration, roundNumber, block] = await Promise.all([
    readContract(config, { address: info.levels, abi: levelsAbi, functionName: 'ownerOf', args: [level], chainId: info.chainId }),
    readContract(config, { ...vault, functionName: 'playFee' }),
    readContract(config, { ...vault, functionName: 'minRoundDuration' }),
    readContract(config, { ...vault, functionName: 'currentRound', args: [level] }),
    getBlock(config, { chainId: info.chainId }),
  ])
  const round = Number(roundNumber)
  const past = Array.from({ length: Math.min(round, HISTORY) }, (_, index) => round - 1 - index)
  const [current, board, ...history] = await Promise.all([
    readContract(config, { ...vault, functionName: 'roundInfo', args: [level, roundNumber] }),
    readContract(config, { ...vault, functionName: 'leaderboard', args: [level, roundNumber] }),
    ...past.map((index) => readContract(config, { ...vault, functionName: 'roundInfo', args: [level, BigInt(index)] })),
  ])
  return {
    ...summary,
    owner,
    fee,
    minRoundDuration,
    round,
    current,
    board,
    history: past.map((index, position) => ({ round: index, info: history[position] })),
    chainTime: block.timestamp,
  }
}

export interface Balances {
  usdt: bigint
  allowance: bigint
  withdrawable: bigint
}

export async function loadBalances(config: Config, info: ChainInfo, account: Address): Promise<Balances> {
  const [usdt, allowance, withdrawable] = await Promise.all([
    readContract(config, { address: info.usdt, abi: usdtAbi, functionName: 'balanceOf', args: [account], chainId: info.chainId }),
    readContract(config, { address: info.usdt, abi: usdtAbi, functionName: 'allowance', args: [account, info.vault], chainId: info.chainId }),
    readContract(config, { address: info.vault, abi: vaultAbi, functionName: 'withdrawable', args: [account], chainId: info.chainId }),
  ])
  return { usdt, allowance, withdrawable }
}

/** A paid play that has not been scored yet, remembered so a reload does not cost another fee. */
export const pendingPlay = {
  key: (info: ChainInfo, account: string, levelId: number) => `beatmint.play.${info.chainId}.${info.vault}.${account.toLowerCase()}.${levelId}`,
  get(info: ChainInfo, account: string, levelId: number): number | null {
    const raw = localStorage.getItem(this.key(info, account, levelId))
    const id = raw === null ? NaN : Number(raw)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  },
  set(info: ChainInfo, account: string, levelId: number, playId: number): void {
    localStorage.setItem(this.key(info, account, levelId), String(playId))
  },
  clear(info: ChainInfo, account: string, levelId: number): void {
    localStorage.removeItem(this.key(info, account, levelId))
  },
}

/** True while `playId` can still be played and scored by `account`. */
export async function playIsOpen(config: Config, info: ChainInfo, playId: number, account: Address, levelId: number, round: number): Promise<boolean> {
  const [player, level, playRound, scored] = await readContract(config, {
    address: info.vault,
    abi: vaultAbi,
    functionName: 'plays',
    args: [BigInt(playId)],
    chainId: info.chainId,
  })
  return player.toLowerCase() === account.toLowerCase() && Number(level) === levelId && playRound === round && !scored
}
