import { signTypedData } from 'wagmi/actions'
import { privateKeyToAccount } from 'viem/accounts'
import { scoreClaimTypedData } from './claim'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { parseEventLogs } from 'viem'
import { getBlock, readContract } from 'wagmi/actions'
import type { Beatmap } from '../engine'
import type { PlayResult } from '../screens/Play'
import { autoSubmitClaimed, autoSubmitKey, claimAutoSubmit, submitBlocker } from '../submission'
import { levelsAbi, usdtAbi, vaultAbi } from './abi'
import { type SignedScore, requestScore, uploadLevel } from './api'
import { explainError, formatUsdt, gasCoin, sameAddress, shortAddress, txUrl } from './format'
import { type RelayerStatus, guestApi, loadRelayerStatus, signPermit, signPlay } from './guest'
import { formatCoin, joinUrl, playsInRound } from '../host'
import { QrCode } from '../QrCode'
import { audioContext, encodeWav, renderDemoTrack, resumeAudio, toMono } from '../audio'
import { type AiMode, MAX_PROMPT_CHARS, fetchLeaderLine, generateSong, loadAiMode } from '../songs'
import { buildLevel, loadEngine } from '../engine'
import { type FallbackLevel, fetchFallbackAudio, loadFallbackLevels } from '../fallback'
import { loadFeatures } from '../features'
import { type LastBrief, type PasscodeAnswer, briefText, checkPasscode, closeRoundOnServer, fetchLastBrief, hostHeaders, mintOnServer, rememberPasscode, storedPasscode } from '../hostPasscode'
import { FORGE_STAGES, ForgeError, type ForgeSource, type ForgeStatus, forgeLevel, forgeText } from '../hostForge'
import { VOICE_BUDGET_MS, type Voice, newLeader, speak } from '../voice'
import { type BossLine, bossName, castBoss, formatHp } from '../boss'
import { BossSprite } from '../BossSprite'
import { RUSH_DONE_MS, type RaidFeed, type RaidFighter, type RaidView, bossOf, lastTier, raidCue, watchRaid } from '../raid'
import { type Balances, type LevelState, type LevelSummary, loadBalances, loadLevel, loadLevels, pendingPlay, playIsOpen } from './reads'
import { SolanaMirrors } from './SolanaMirrors'
import { mirrorsChanged } from './solana'
import { askUntil } from './retry'
import { TxStatus } from './TxStatus'
import { type Address, type TxRequest, useTx, useWallet } from './wallet'

export { ChainProvider } from './ChainProvider'

/** A paid play on its way through the game and back to the chain. */
export interface ChainRun {
  levelId: number
  playId: number
  hash: string
  title: string
  player: Address
  creator: Address
}

function useRefresh(): [number, () => void] {
  return useReducer((count: number) => count + 1, 0)
}

function useBalances(version: number): Balances | null {
  const { config, info, account } = useWallet()
  const [balances, setBalances] = useState<Balances | null>(null)
  useEffect(() => {
    let current = true
    if (!account) return
    loadBalances(config, info, account)
      .then((next) => current && setBalances(next))
      .catch(() => current && setBalances(null))
    return () => {
      current = false
    }
  }, [config, info, account, version])
  return account ? balances : null
}

export function WalletBar({ onNavigate }: { onNavigate: (hash: string) => void }) {
  const wallet = useWallet()
  const { info, account } = wallet
  const [version, refresh] = useRefresh()
  const balances = useBalances(version)
  const tx = useTx()

  return (
    <nav className="walletbar" aria-label="wallet">
      <div className="walletbar-links">
        <button type="button" className="link" onClick={() => onNavigate('')}>
          สร้างด่าน
        </button>
        <button type="button" className="link" onClick={() => onNavigate('#/levels')}>
          ด่านทั้งหมด
        </button>
        <button type="button" className="link" onClick={() => onNavigate('#/creator')}>
          ผู้สร้าง
        </button>
      </div>
      <div className="walletbar-account">
        {wallet.guest && (
          <>
            <span className="guest-tag" title={`wallet ชั่วคราวในเบราว์เซอร์นี้ ไม่ต้องมี ${gasCoin(info.chainId)}: server ส่ง transaction ให้`}>
              GUEST
            </span>
            <span className="mono">{shortAddress(wallet.guest.address)}</span>
            <span className="mono" data-testid="usdt-balance">
              {balances ? `${formatUsdt(balances.usdt)} USDT` : '… USDT'}
            </span>
          </>
        )}
        {(!account || wallet.guest) && wallet.devWallet && (
          <button type="button" className="btn btn-small" onClick={wallet.connectDev}>
            ใช้ wallet ทดสอบ (anvil)
          </button>
        )}
        {(!account || wallet.guest) && wallet.hasInjected && (
          <button type="button" className="btn btn-small" onClick={wallet.connectInjected}>
            {wallet.guest ? 'ใช้ MetaMask แทน' : 'เชื่อม wallet'}
          </button>
        )}
        {!account && !wallet.hasInjected && !wallet.devWallet && <span className="hint">ไม่พบ wallet ในเบราว์เซอร์นี้</span>}
        {account && !wallet.guest && (
          <>
            {wallet.accounts.length > 1 ? (
              <select aria-label="account" value={account} onChange={(event) => wallet.selectAccount(event.target.value as Address)}>
                {wallet.accounts.map((address) => (
                  <option key={address} value={address}>
                    {shortAddress(address)}
                  </option>
                ))}
              </select>
            ) : (
              <span className="mono">{shortAddress(account)}</span>
            )}
            <span className="mono" data-testid="usdt-balance">
              {balances ? `${formatUsdt(balances.usdt)} USDT` : '… USDT'}
            </span>
            {!info.sponsoredPlay && (
              <button
                type="button"
                className="btn btn-small"
                disabled={tx.busy}
                onClick={async () => {
                  await tx.send({ label: 'ขอ USDT ทดสอบ', address: info.usdt, abi: usdtAbi, functionName: 'faucet' })
                  refresh()
                }}
              >
                +100 USDT
              </button>
            )}
            <button type="button" className="link" onClick={wallet.disconnect}>
              {info.relayer ? 'กลับเป็น guest' : 'ออก'}
            </button>
          </>
        )}
      </div>
      {wallet.wrongChain && (
        <p className="warn">
          wallet อยู่ผิด network{' '}
          <button type="button" className="btn btn-small" onClick={wallet.switchToChain}>
            สลับเป็น chain {info.chainId}
          </button>
        </p>
      )}
      {wallet.error && <p className="warn">{wallet.error}</p>}
      <TxStatus state={tx.state} explorerUrl={info.explorerUrl} />
    </nav>
  )
}

interface MintProps {
  title: string
  /** The prompt the song was made from, stored with the level for players to see. */
  prompt?: string
  /** Shows the operator's explanation when minting is switched off. */
  debug?: boolean
  hash: string
  beatmap: Beatmap
  audio: { bytes: ArrayBuffer; type: string }
  onMinted: (levelId: number) => void
}

export function MintPanel({ title, prompt, debug, hash, beatmap, audio, onMinted }: MintProps) {
  const { info, account, guest } = useWallet()
  const tx = useTx()
  const [step, setStep] = useState('')
  const [error, setError] = useState('')

  const mint = async () => {
    setError('')
    try {
      setStep('กำลังอัปโหลดเพลงและโน้ต…')
      const tokenUri = await uploadLevel(hash, title, beatmap, audio, prompt)
      setStep('')
      const receipt = await tx.send({ label: 'Mint ด่าน', address: info.levels, abi: levelsAbi, functionName: 'mint', args: [tokenUri, hash] })
      if (!receipt) return
      const [minted] = parseEventLogs({ abi: levelsAbi, eventName: 'LevelMinted', logs: receipt.logs })
      if (minted) onMinted(Number(minted.args.levelId))
    } catch (reason) {
      setStep('')
      setError(explainError(reason))
    }
  }

  return (
    <div className="mint">
      <button type="button" className="btn" onClick={mint} disabled={!account || !!guest || !!info.mintBlocked || tx.busy || !!step}>
        MINT เป็น NFT
      </button>
      {(!account || guest) && <span className="hint">เชื่อม wallet ก่อนจึงจะ mint ได้{guest ? ' (guest เล่นได้อย่างเดียว)' : ''}</span>}
      {info.mintBlocked &&
        // The reason is a server setting: it helps whoever runs the server, nobody else.
        (import.meta.env.DEV || debug ? (
          <p className="warn" data-testid="mint-blocked">
            ยัง mint ไม่ได้: server ใช้ URL ชั่วคราว ({info.publicBaseUrl}) ซึ่งจะถูกเขียนลง NFT ถาวรแล้วใช้ไม่ได้ภายหลัง ตั้ง PUBLIC_BASE_URL เป็น URL ถาวรก่อน
          </p>
        ) : (
          <span className="hint" data-testid="mint-blocked">
            ตอนนี้ยังปิดการ mint อยู่ ด่านนี้เล่นได้ตามปกติ
          </span>
        ))}
      {step && <p className="busy">{step}</p>}
      {error && <p className="warn">{error}</p>}
      <TxStatus state={tx.state} explorerUrl={info.explorerUrl} />
    </div>
  )
}

export function LevelList({ onOpen, mine }: { onOpen: (levelId: number) => void; mine?: boolean }) {
  const { config, info, account } = useWallet()
  const [levels, setLevels] = useState<LevelSummary[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let current = true
    loadLevels(config, info)
      .then((all) => current && setLevels(all))
      .catch((reason: unknown) => current && setError(explainError(reason)))
    return () => {
      current = false
    }
  }, [config, info])

  const shown = levels?.filter((level) => !mine || sameAddress(level.creator, account))
  return (
    <section className="panel">
      <h2>{mine ? 'ด่านที่ฉันสร้าง' : 'ด่านทั้งหมด'}</h2>
      {error && <p className="warn">โหลดรายการด่านไม่ได้: {error}</p>}
      {!shown && !error && <p className="busy">กำลังโหลด…</p>}
      {shown?.length === 0 && <p className="hint">{mine ? 'ยังไม่ได้ mint ด่าน' : 'ยังไม่มีด่าน สร้างด่านแรกได้ที่หน้า "สร้างด่าน"'}</p>}
      <ul className="levels">
        {shown?.map((level) => (
          <li key={level.id}>
            <button type="button" className="level-row" onClick={() => onOpen(level.id)}>
              <b>#{level.id}</b>
              <span>{level.title}</span>
              <span className="mono">{shortAddress(level.creator)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

interface LevelPageProps {
  levelId: number
  /** Debug-mode runs cannot be submitted, so paying is held back while it is on. */
  debug: boolean
  /** Shown while the game is being loaded after paying. */
  loading: string
  onPlay: (run: ChainRun) => void
  /** False while the automatic audio offset is in use. */
  calibrated: boolean
  onCalibrate: () => void
}

export function LevelPage({ levelId, debug, loading, onPlay, calibrated, onCalibrate }: LevelPageProps) {
  const { config, info, account, guest } = useWallet()
  const [version, refresh] = useRefresh()
  const [level, setLevel] = useState<LevelState | null | undefined>(undefined)
  const [resumable, setResumable] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [preparing, setPreparing] = useState('')
  const [guestError, setGuestError] = useState('')
  const balances = useBalances(version)
  const tx = useTx()

  useEffect(() => {
    let current = true
    loadLevel(config, info, levelId)
      .then(async (next) => {
        if (!current) return
        setLevel(next)
        setError('')
        const saved = account && next ? pendingPlay.get(info, account, levelId) : null
        if (!saved || !account || !next) return setResumable(null)
        const open = await playIsOpen(config, info, saved, account, levelId, next.round)
        if (!current) return
        if (!open) pendingPlay.clear(info, account, levelId)
        setResumable(open ? saved : null)
      })
      .catch((reason: unknown) => current && setError(explainError(reason)))
    return () => {
      current = false
    }
  }, [config, info, levelId, account, version])

  const run = useCallback(
    (playId: number): ChainRun | null => (level && account ? { levelId, playId, hash: level.hash, title: level.title, player: account, creator: level.creator } : null),
    [level, account, levelId],
  )

  if (error) return <p className="warn">โหลดด่านไม่ได้: {error}</p>
  if (level === undefined) return <p className="busy">กำลังโหลดด่าน…</p>
  if (level === null) return <p className="warn">ไม่มีด่านหมายเลข {levelId}</p>

  const isOwner = sameAddress(level.owner, account)
  const closableAt = level.current.startedAt + level.minRoundDuration
  const tooYoung = level.current.pool > 0n && level.chainTime < closableAt
  const claimable = level.history.filter(({ info: round }) => sameAddress(round.winner, account) && !round.claimed)
  const lastClosed = level.history[0]
  const needsApproval = !!balances && balances.allowance < level.fee
  // A guest is topped up from the faucet by the relayer, so an empty wallet does not block them.
  const tooPoor = !guest && !!balances && balances.usdt < level.fee

  const pay = async () => {
    if (!account) return
    const read = { chainId: info.chainId } as const
    /** Signatures are valid for ten minutes of chain time. */
    const deadline = async () => (await getBlock(config, read)).timestamp + 600n
    if (guest && info.sponsoredPlay) {
      // Mainnet: the server pays the fee with its own USDT; the guest only signs for the play.
    } else if (guest) {
      // Test USDT from the faucet and the vault's approval, each only if still missing.
      const fresh = await loadBalances(config, info, guest.address).catch(() => null)
      if (!fresh || fresh.usdt < level.fee || fresh.allowance < level.fee) {
        setGuestError('')
        try {
          setPreparing('กำลังเตรียม wallet guest (ขอ USDT ทดสอบ + อนุมัติ)…')
          let permit = null
          if (!fresh || fresh.allowance < level.fee) {
            const nonce = await readContract(config, { ...read, address: info.usdt, abi: usdtAbi, functionName: 'nonces', args: [guest.address] })
            permit = await signPermit(guest, info, nonce, await deadline())
          }
          await guestApi.setup(guest.address, permit)
        } catch (reason) {
          setGuestError(explainError(reason))
          return
        } finally {
          setPreparing('')
        }
      }
    } else if (needsApproval) {
      const approved = await tx.send({ label: 'อนุมัติ USDT', address: info.usdt, abi: usdtAbi, functionName: 'approve', args: [info.vault, level.fee] })
      if (!approved) return
    }
    let relayedPlayId: number | null = null
    const receipt = await tx.send({
      label: 'จ่ายค่าเล่น',
      address: info.vault,
      abi: vaultAbi,
      functionName: 'payToPlay',
      args: [BigInt(levelId)],
      relay: async (burner) => {
        const nonce = await readContract(config, { ...read, address: info.vault, abi: vaultAbi, functionName: 'playNonces', args: [burner.address] })
        const until = await deadline()
        const reply = await guestApi.play(burner.address, levelId, until, await signPlay(burner, info, levelId, nonce, until))
        relayedPlayId = reply.playId
        return reply
      },
    })
    if (!receipt) return refresh()
    const [played] = parseEventLogs({ abi: vaultAbi, eventName: 'Played', logs: receipt.logs })
    // A guest's play id also comes in the server's answer, for when this browser's RPC has
    // no receipt to read it from yet.
    if (!played && relayedPlayId === null) return refresh()
    const playId = played ? Number(played.args.playId) : Number(relayedPlayId)
    pendingPlay.set(info, account, levelId, playId)
    const next = run(playId)
    if (next) onPlay(next)
  }

  const act = async (label: string, functionName: string, args: readonly unknown[], relay?: TxRequest['relay']) => {
    await tx.send({ label, address: info.vault, abi: vaultAbi, functionName, args, relay })
    refresh()
  }

  return (
    <section className="panel level-page" data-level={levelId}>
      <p className="eyebrow">LEVEL #{levelId}</p>
      <h2>{level.title}</h2>
      <dl className="facts">
        <dt>ผู้สร้าง</dt>
        <dd className="mono">{shortAddress(level.creator)}</dd>
        <dt>เจ้าของ NFT</dt>
        <dd className="mono">
          {shortAddress(level.owner)}
          {isOwner ? ' (คุณ)' : ''}
        </dd>
        <dt>ค่าเล่น</dt>
        <dd data-testid="play-fee">
          {formatUsdt(level.fee)} USDT (70% ผู้สร้าง · 30% เงินรางวัล){guest && info.sponsoredPlay ? ' · ระบบออกค่าเล่นให้' : ''}
        </dd>
        <dt>รอบที่</dt>
        <dd>{level.round + 1}</dd>
        <dt>เงินรางวัลรอบนี้</dt>
        <dd data-testid="pool">{formatUsdt(level.current.pool)} USDT</dd>
      </dl>

      <div className="row">
        {resumable !== null ? (
          <button type="button" className="btn btn-primary" disabled={!!loading} onClick={() => { const next = run(resumable); if (next) onPlay(next) }}>
            เล่นรอบที่จ่ายไว้แล้ว
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={pay} disabled={!account || tx.busy || debug || tooPoor || !!loading || !!preparing}>
            {guest && info.sponsoredPlay ? 'เล่นเลย (ระบบออกค่าเล่นให้)' : `PAY TO PLAY · ${formatUsdt(level.fee)} USDT`}
          </button>
        )}
        {isOwner && (
          <button type="button" className="btn" disabled={tx.busy || level.current.pool === 0n || tooYoung} onClick={() => act('ปิดรอบ', 'closeRound', [BigInt(levelId)])}>
            ปิดรอบ
          </button>
        )}
        {claimable.map(({ round, info: closed }) => (
          <button key={round} type="button" className="btn" disabled={tx.busy} onClick={() => act('รับรางวัล', 'claimPrize', [BigInt(levelId), BigInt(round)], (burner) => guestApi.claim(burner.address, levelId, round))}>
            รับรางวัลรอบ {round + 1} · {formatUsdt(closed.pool)} USDT
          </button>
        ))}
      </div>
      {loading && <p className="busy">{loading}</p>}
      {preparing && <p className="busy">{preparing}</p>}
      {guestError && <p className="warn">เตรียม wallet guest ไม่สำเร็จ: {guestError}</p>}
      {guest && resumable === null && !preparing && <p className="hint" data-testid="guest-hint">{info.sponsoredPlay ? 'ไม่ต้องสมัคร ไม่ต้องมีเงิน · ชนะแล้วรางวัล USDT เข้ากระเป๋า guest ในเบราว์เซอร์นี้' : `เล่นแบบ guest: ไม่ต้องมี wallet หรือ ${gasCoin(info.chainId)} ได้ USDT ทดสอบให้อัตโนมัติ`}</p>}
      {!account && <p className="hint">เชื่อม wallet เพื่อจ่ายและเล่น</p>}
      {account && debug && resumable === null && <p className="warn">ปิดโหมด debug ก่อน: ผลที่เล่นในโหมด debug ส่งคะแนนไม่ได้</p>}
      {account && tooPoor && resumable === null && <p className="warn">{info.sponsoredPlay ? 'USDT ใน wallet นี้ไม่พอจ่ายค่าเล่น' : 'USDT ไม่พอ กด +100 USDT ที่แถบด้านบน'}</p>}
      {isOwner && tooYoung && <p className="hint">ปิดรอบได้หลัง {new Date(Number(closableAt) * 1000).toLocaleTimeString()}</p>}
      {/* A paid play never stops to offer calibration; whoever wants it finds it here. */}
      <p className="hint">
        {calibrated ? 'จูนเสียงกับจอแล้ว' : 'เสียงกับโน้ตไม่ตรงกัน?'}{' '}
        <button type="button" className="link" data-testid="calibrate-link" onClick={onCalibrate}>
          {calibrated ? 'calibrate ใหม่' : 'calibrate (15 วินาที)'}
        </button>
      </p>
      <TxStatus state={tx.state} explorerUrl={info.explorerUrl} guest={!!guest} />
      <SolanaMirrors levelId={levelId} watch={level.round} />

      <h3>LEADERBOARD · รอบ {level.round + 1}</h3>
      {level.board.length === 0 ? (
        <p className="hint">ยังไม่มีคะแนนในรอบนี้</p>
      ) : (
        <ol className="board">
          {level.board.map((entry, index) => (
            <li key={entry.player} className={sameAddress(entry.player, account) ? 'me' : ''}>
              <span className="board-rank">{index + 1}</span>
              <span className="mono">{shortAddress(entry.player)}</span>
              <b>{entry.score.toString()}</b>
            </li>
          ))}
        </ol>
      )}
      {lastClosed && (
        <p className="hint" data-testid="last-round">
          รอบ {lastClosed.round + 1} ปิดแล้ว ·{' '}
          {/^0x0+$/.test(lastClosed.info.winner)
            ? 'ไม่มีผู้ชนะ เงินรางวัลยกมารอบนี้'
            : `ผู้ชนะ ${shortAddress(lastClosed.info.winner)} · ${lastClosed.info.claimed ? 'รับรางวัลแล้ว' : `รางวัล ${formatUsdt(lastClosed.info.pool)} USDT ยังไม่ได้รับ`}`}
        </p>
      )}
    </section>
  )
}

export function CreatorPage({ onOpen }: { onOpen: (levelId: number) => void }) {
  const { info, account } = useWallet()
  const [version, refresh] = useRefresh()
  const balances = useBalances(version)
  const tx = useTx()

  if (!account) return <p className="hint panel">เชื่อม wallet เพื่อดูรายได้ของผู้สร้าง</p>
  return (
    <>
      <section className="panel">
        <h2>รายได้ผู้สร้าง</h2>
        <p className="score" data-testid="withdrawable">
          {balances ? formatUsdt(balances.withdrawable) : '…'} <small>USDT ถอนได้</small>
        </p>
        <div className="row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={tx.busy || !balances || balances.withdrawable === 0n}
            onClick={async () => {
              await tx.send({ label: 'ถอนรายได้', address: info.vault, abi: vaultAbi, functionName: 'withdraw' })
              refresh()
            }}
          >
            WITHDRAW
          </button>
        </div>
        <p className="hint">ได้ 70% ของค่าเล่นทุกครั้งที่มีคนจ่ายเล่นด่านที่คุณ mint (แม้จะขาย NFT ไปแล้ว)</p>
        <TxStatus state={tx.state} explorerUrl={info.explorerUrl} />
      </section>
      <LevelList onOpen={onOpen} mine />
    </>
  )
}

interface SubmitProps {
  run: ChainRun
  result: PlayResult
  onLevel: () => void
}

export function SubmitPanel({ run, result, onLevel }: SubmitProps) {
  const { info, config, account, guest } = useWallet()
  const tx = useTx()
  const [step, setStep] = useState('')
  const [error, setError] = useState('')
  const [signed, setSigned] = useState<SignedScore | null>(null)
  const blocker = submitBlocker(result) ?? (sameAddress(account, run.player) ? null : 'สลับกลับไปใช้ wallet ที่จ่ายค่าเล่นรอบนี้ก่อน')
  // A guest's run goes up by itself as soon as the result is on screen, through the relayer.
  // A wallet player still presses the button (their wallet asks them to sign). AUTO PLAY and
  // debug runs are never sent.
  // A run that scored nothing (paid for, then left alone) is not sent by itself: it would
  // only put a zero on the leaderboard. The button still sends it.
  const scored = result.summary.score > 0
  const autoSend = !!guest && !blocker && scored
  const sentKey = autoSubmitKey(info.chainId, info.vault, run.playId)
  // Sent by itself before (the result shown again, or a reload and the same open play played
  // again): this time the player decides, with the button.
  const [manual] = useState(() => autoSend && autoSubmitClaimed(sentKey))
  const started = useRef(false)

  const submit = async () => {
    setError('')
    try {
      // The request is signed by the wallet that paid, so nobody else can use this play up.
      const claim = scoreClaimTypedData(info, run.playId, run.levelId, result.inputLog)
      let playerSignature: `0x${string}`
      if (guest) {
        playerSignature = await privateKeyToAccount(guest.privateKey).signTypedData(claim)
      } else {
        setStep('ยืนยันใน wallet ว่าคะแนนนี้เป็นของคุณ (เซ็นข้อความ ไม่เสีย gas)…')
        playerSignature = await signTypedData(config, { ...claim, account: run.player })
      }
      setStep('server กำลังตรวจคะแนนจากการกดของคุณ…')
      const score = await requestScore({
        playId: run.playId,
        levelId: run.levelId,
        player: run.player,
        inputLog: result.inputLog,
        playerSignature,
        auto: result.auto,
        debug: result.debug,
      })
      setSigned(score)
      setStep('')
      const receipt = await tx.send({
        label: 'ส่งคะแนน',
        address: info.vault,
        abi: vaultAbi,
        functionName: 'submitScore',
        args: [BigInt(score.playId), BigInt(score.score), BigInt(score.deadline), score.signature],
        relay: async () => {
          try {
            return await guestApi.score(score.playId, score.score, score.deadline, score.signature)
          } catch (reason) {
            // The server could not confirm it, but the transaction may be mined all the
            // same (a slow block, a rate-limited RPC), and a second try is refused once the
            // first one landed. So the chain is asked, quietly: for up to a minute when the
            // chain could not be reached, once otherwise. A play that has its score is sent.
            const patience = (reason as { code?: string }).code === 'chain_unreachable' ? 60_000 : 0
            const scored = await askUntil(
              async () => (await readContract(config, { address: info.vault, abi: vaultAbi, functionName: 'plays', args: [BigInt(score.playId)], chainId: info.chainId }))[3],
              patience,
              5_000,
            )
            if (!scored) throw reason
            return {}
          }
        },
      })
      if (receipt) pendingPlay.clear(info, run.player, run.levelId)
    } catch (reason) {
      setStep('')
      setError(explainError(reason))
    }
  }
  useEffect(() => {
    if (!autoSend || manual || started.current) return
    started.current = true
    // The first render's submit is the one wanted: it sends the run on screen.
    if (claimAutoSubmit(sentKey)) void Promise.resolve().then(submit)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per play, not once per render
  }, [autoSend, manual, sentKey])

  const done = tx.state.phase === 'success'
  const failed = !!error || tx.state.phase === 'failed'
  const sending = !!step || tx.busy
  const link = done && 'hash' in tx.state && tx.state.hash ? txUrl(info.explorerUrl, tx.state.hash) : null
  const autoState = done ? 'sent' : sending ? 'sending' : failed ? 'failed' : manual ? 'manual' : 'sending'
  return (
    <section className="panel submit">
      <h3>LEADERBOARD · LEVEL #{run.levelId}</h3>
      {blocker ? (
        <p className="warn">{blocker}</p>
      ) : guest && !scored && !done ? (
        <>
          <p className="hint" data-testid="auto-submit-skipped">รอบนี้ไม่ได้คะแนน เลยไม่ได้ส่งให้อัตโนมัติ ถ้าจะส่งก็กดได้</p>
          <button type="button" className="btn" onClick={submit} disabled={sending}>
            ส่งคะแนนขึ้น chain
          </button>
          {error && <p className="warn">ส่งคะแนนไม่ได้: {error}</p>}
          <TxStatus state={tx.state} explorerUrl={info.explorerUrl} guest />
        </>
      ) : autoSend || (guest && done) ? (
        <div className="auto-submit" data-testid="auto-submit" data-state={autoState}>
          {autoState === 'sending' && (
            <p className="busy" role="status">
              กำลังส่งคะแนนขึ้น chain ให้อัตโนมัติ (ไม่เสียค่า gas)…
              {step && <span className="auto-submit-step"> {step}</span>}
            </p>
          )}
          {autoState === 'sent' && (
            <p className="tx tx-success" role="status" data-tx="success">
              <b>ส่งคะแนนแล้ว</b> · ขึ้น leaderboard ของรอบนี้
              {link && (
                <>
                  {' · '}
                  <a href={link} target="_blank" rel="noreferrer">
                    ดูบน KubScan
                  </a>
                </>
              )}
            </p>
          )}
          {autoState === 'failed' && (
            <>
              <p className="warn" role="alert">
                ส่งคะแนนไม่ได้: {error || (tx.state.phase === 'failed' ? tx.state.message : '')}
              </p>
              <button type="button" className="btn btn-primary" data-testid="auto-submit-retry" onClick={submit} disabled={sending}>
                ลองใหม่
              </button>
            </>
          )}
          {autoState === 'manual' && (
            <>
              <p className="hint">คะแนนของ play นี้เคยถูกส่งให้อัตโนมัติไปแล้ว ถ้ายังไม่ขึ้น leaderboard กดส่งเองได้</p>
              <button type="button" className="btn btn-primary" onClick={submit} disabled={sending}>
                ส่งคะแนนขึ้น chain
              </button>
            </>
          )}
          {signed && (
            <p className="hint" data-testid="signed-score">
              คะแนนที่ server ยืนยัน: <b>{signed.score}</b>
            </p>
          )}
        </div>
      ) : (
        <>
          {!done && (
            <button type="button" className="btn btn-primary" onClick={submit} disabled={tx.busy || !!step}>
              ส่งคะแนนขึ้น chain
            </button>
          )}
          {step && <p className="busy">{step}</p>}
          {signed && (
            <p className="hint" data-testid="signed-score">
              คะแนนที่ server ยืนยัน: <b>{signed.score}</b>
            </p>
          )}
          {error && <p className="warn">ส่งคะแนนไม่ได้: {error}</p>}
          <TxStatus state={tx.state} explorerUrl={info.explorerUrl} guest={!!guest} />
        </>
      )}
      <button type="button" className="btn" onClick={onLevel}>
        กลับไปหน้าด่าน
      </button>
    </section>
  )
}

const HOST_POLL_MS = 2000

/**
 * The host's own way to make the next level without leaving the projector screen: a prompt
 * becomes a song, a level with a boss and a minted NFT, and the screen then switches to it.
 * When the song service is down, a backup song or a level that already exists does instead.
 */
function HostForge({ onReady }: { onReady: (levelId: number) => void }) {
  const { info, account, guest } = useWallet()
  const tx = useTx()
  const [prompt, setPrompt] = useState('')
  const [status, setStatus] = useState<ForgeStatus | null>(null)
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState<ForgeError | null>(null)
  const [ai, setAi] = useState<AiMode | undefined>(undefined)
  const [backups, setBackups] = useState<FallbackLevel[]>([])
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    void loadAiMode().then(setAi)
    void loadFallbackLevels().then(setBackups)
  }, [])
  // The wait is counted on screen, so the room can see that something is happening.
  const busy = status !== null
  // Which language model wrote the last brief: read when the screen opens and at every
  // step of a level being made (the brief is there once composing starts).
  const [lastBrief, setLastBrief] = useState<LastBrief | null>(null)
  const stage = status?.stage
  useEffect(() => {
    let current = true
    void fetchLastBrief().then((brief) => current && setLastBrief(brief))
    return () => {
      current = false
    }
  }, [stage])
  useEffect(() => {
    if (!busy) return
    const started = performance.now()
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - started) / 1000)), 500)
    return () => clearInterval(timer)
  }, [busy])

  // The server mints with its own key, so the host needs no wallet. A connected wallet can
  // still be chosen: the level then belongs to that wallet instead of the server's.
  const walletReady = !!account && !guest
  const [ownWallet, setOwnWallet] = useState(false)
  const serverMints = !!info.hostMinter && !(ownWallet && walletReady)
  const canMint = !info.mintBlocked && (serverMints || walletReady)
  const make = async (source: ForgeSource) => {
    setError(null)
    setSeconds(0)
    setStatus({ stage: source.kind === 'prompt' ? 'planning' : 'analysing' })
    // While a level is being made the box sits at the top of the screen (see .host-forge):
    // bring it into view, so the room sees the wait without anyone scrolling.
    requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'start' }))
    try {
      const { levelId } = await forgeLevel(
        source,
        {
          generate: (text, onStatus) => generateSong(text, onStatus, undefined, { url: '/api/host/songs', headers: hostHeaders() }),
          fetchSong: async (url) => {
            const response = await fetch(url)
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            return { bytes: await response.arrayBuffer(), type: response.headers.get('content-type') ?? 'audio/wav' }
          },
          analyse: async (song, difficulty, askedBpm) => {
            await loadEngine()
            // decodeAudioData takes ownership of the buffer it is given, so it gets a copy.
            const buffer = await audioContext().decodeAudioData(song.bytes.slice(0))
            // Let the status paint before the synchronous analysis runs.
            await new Promise(requestAnimationFrame)
            return buildLevel(song.bytes, toMono(buffer), buffer.sampleRate, difficulty, true, askedBpm)
          },
          // With the passcode: the host's levels are not counted against the players' limits.
          upload: (hash, title, beatmap, audio, levelPrompt) => uploadLevel(hash, title, beatmap, audio, levelPrompt, hostHeaders()),
          mint: async (tokenUri, hash) => {
            if (serverMints) return mintOnServer(hash)
            const receipt = await tx.send({ label: 'Mint ด่าน', address: info.levels, abi: levelsAbi, functionName: 'mint', args: [tokenUri, hash as `0x${string}`] })
            if (!receipt) return null
            const [minted] = parseEventLogs({ abi: levelsAbi, eventName: 'LevelMinted', logs: receipt.logs })
            return minted ? Number(minted.args.levelId) : null
          },
        },
        setStatus,
      )
      setStatus(null)
      setPrompt('')
      onReady(levelId)
    } catch (reason) {
      setStatus(null)
      setError(reason instanceof ForgeError ? reason : new ForgeError('planning', reason))
    }
  }
  const builtIn = (): ForgeSource => ({
    kind: 'backup',
    title: 'Demo Loop 124',
    load: async () => {
      const buffer = await renderDemoTrack()
      return { bytes: encodeWav(toMono(buffer), buffer.sampleRate), type: 'audio/wav' }
    },
  })
  // Backup songs are offered when the song service cannot be used: switched off, or just failed.
  const offerBackups = ai === null || !!error?.songServiceDown

  return (
    <div ref={box} className="host-forge" data-testid="host-forge" data-stage={status?.stage ?? (error ? 'failed' : 'idle')}>
      <form
        className="host-forge-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (!busy && canMint && prompt.trim()) void make({ kind: 'prompt', prompt })
        }}
      >
        <label className="eyebrow" htmlFor="host-prompt">
          สร้างด่านใหม่ให้ทั้งห้อง · พิมพ์แนวเพลง แล้ว AI จะแต่งเพลง สร้างบอส และ mint ให้
        </label>
        <div className="host-forge-row">
          <input
            id="host-prompt"
            data-testid="host-prompt"
            value={prompt}
            maxLength={MAX_PROMPT_CHARS}
            placeholder="เช่น หมอลำซิ่ง 150 BPM · synthwave night drive"
            onChange={(event) => setPrompt(event.target.value)}
            disabled={busy || ai === null}
          />
          <button type="submit" className="btn" data-testid="host-forge-go" disabled={busy || !canMint || !prompt.trim() || ai === null}>
            สร้างด่าน + บอส
          </button>
        </div>
      </form>
      {briefText(lastBrief) && (
        <p className="hint" data-testid="host-forge-llm" data-provider={lastBrief?.provider}>
          {briefText(lastBrief)}
        </p>
      )}
      {info.hostMinter ? (
        <p className="hint" data-testid="host-forge-minter" data-mint={serverMints ? 'server' : 'wallet'}>
          {info.mintBlocked
            ? 'ตอนนี้ server ปิดการ mint อยู่ จึงสร้างด่านใหม่จากหน้านี้ไม่ได้'
            : serverMints
              ? `server เป็นคน mint ให้ ไม่ต้องใช้ wallet · เจ้าของด่านคือ ${shortAddress(info.hostMinter)}`
              : `mint ด้วย wallet ที่เชื่อมอยู่ · เจ้าของด่านคือ ${account ? shortAddress(account) : ''}`}
          {walletReady && !info.mintBlocked && (
            <label className="host-forge-own">
              <input type="checkbox" data-testid="host-forge-own-wallet" checked={ownWallet} disabled={busy} onChange={(event) => setOwnWallet(event.target.checked)} /> mint ด้วย wallet ของฉันแทน (MetaMask)
            </label>
          )}
        </p>
      ) : (
        !canMint && (
          <p className="hint" data-testid="host-forge-wallet">
            {info.mintBlocked ? 'ตอนนี้ server ปิดการ mint อยู่ จึงสร้างด่านใหม่จากหน้านี้ไม่ได้' : 'เชื่อม wallet ของผู้จัดก่อน (แถบด้านบน) จึงจะสร้างและ mint ด่านจากหน้านี้ได้'}
          </p>
        )
      )}
      {ai === null && <p className="hint">server นี้ไม่ได้เปิดบริการแต่งเพลง ใช้เพลงสำรองหรือด่านที่มีอยู่แล้วแทนได้</p>}
      {status && (
        <div className="host-forge-status" role="status" data-testid="host-forge-status">
          <p className="host-forge-now">{forgeText(status)}</p>
          <ol className="host-forge-steps" aria-hidden="true">
            {FORGE_STAGES.map((stage, index) => (
              <li key={stage} className={stage === status.stage ? 'now' : index < FORGE_STAGES.indexOf(status.stage) ? 'done' : ''} />
            ))}
          </ol>
          <p className="host-forge-wait">
            รอมาแล้ว <b>{seconds}</b> วินาที{status.bpm ? ` · ${status.bpm} BPM` : ''} · เพลงใหม่ใช้เวลาราวครึ่งนาทีถึงหนึ่งนาที
          </p>
        </div>
      )}
      {error && (
        <div className="host-forge-failed" role="alert" data-testid="host-forge-error">
          <p className="warn">
            {error.songServiceDown ? 'บริการแต่งเพลงใช้ไม่ได้ตอนนี้' : 'สร้างด่านไม่สำเร็จ'} ({error.message})
            {error.songServiceDown ? ' · เลือกเพลงสำรองหรือด่านที่มีอยู่แล้วด้านล่าง หรือลองใหม่อีกครั้ง' : ' · ลองใหม่อีกครั้ง หรือเลือกด่านที่มีอยู่แล้ว'}
          </p>
        </div>
      )}
      {offerBackups && !busy && (
        <div className="host-forge-backups" data-testid="host-forge-backups">
          <p className="eyebrow">เพลงสำรอง (ไม่ต้องใช้ AI)</p>
          <div className="host-forge-row">
            <button type="button" className="btn btn-small btn-ghost" data-testid="host-backup-demo" disabled={!canMint} onClick={() => void make(builtIn())}>
              Demo Loop 124
            </button>
            {backups.map((entry) => (
              <button
                type="button"
                key={entry.audio}
                className="btn btn-small btn-ghost"
                disabled={!canMint}
                onClick={() => void make({ kind: 'backup', title: entry.title, askedBpm: entry.askedBpm, load: async () => ({ bytes: await fetchFallbackAudio(entry), type: 'audio/mpeg' }) })}
              >
                {entry.title}
              </button>
            ))}
          </div>
        </div>
      )}
      {(error || ai === null) && !busy && (
        <div className="host-forge-old">
          <p className="eyebrow">หรือเปิดด่านที่มีอยู่แล้ว</p>
          <LevelList onOpen={onReady} />
        </div>
      )}
      <TxStatus state={tx.state} explorerUrl={info.explorerUrl} />
    </div>
  )
}

/**
 * The projector screen for a room playing one level together: a QR code to join and the
 * round's leaderboard, re-read from the chain every two seconds.
 */
/**
 * The host screen is only for whoever has the host's passcode. The passcode is asked for
 * once per tab; players who scan the QR code go straight to the level and never come here.
 */
export function HostPage(props: { levelId: number | null; onPick: (levelId: number) => void }) {
  const { info } = useWallet()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [checking, setChecking] = useState(() => info.hostOpen && storedPasscode() !== null)
  const [refused, setRefused] = useState<Exclude<PasscodeAnswer, { ok: true }> | null>(null)
  const settle = (passcode: string, answer: PasscodeAnswer) => {
    setChecking(false)
    if (answer.ok) {
      rememberPasscode(passcode)
      setRefused(null)
      setOpen(true)
      return
    }
    // A passcode kept from before that no longer works is forgotten, not shown as a typo.
    if (answer.reason !== 'unreachable') rememberPasscode(null)
    setRefused(answer)
  }
  const attempt = async (passcode: string) => {
    setChecking(true)
    settle(passcode, await checkPasscode(passcode))
  }
  // A passcode kept by this tab is tried once, when the screen opens.
  const hostOpen = info.hostOpen
  useEffect(() => {
    const kept = storedPasscode()
    if (!hostOpen || kept === null) return
    let current = true
    void checkPasscode(kept).then((answer) => {
      if (current) settle(kept, answer)
    })
    return () => {
      current = false
    }
  }, [hostOpen])

  if (open) return <HostScreen {...props} />
  if (!info.hostOpen || refused?.reason === 'off') {
    return (
      <p className="warn panel" data-testid="host-closed">
        หน้า host ปิดอยู่: server ยังไม่ได้ตั้ง HOST_PASSCODE ใน .env · ผู้เล่นยังสแกน QR และเล่นได้ตามปกติ
      </p>
    )
  }
  return (
    <form
      className="panel host-gate"
      data-testid="host-gate"
      onSubmit={(event) => {
        event.preventDefault()
        if (typed.trim() && !checking) void attempt(typed)
      }}
    >
      <label className="eyebrow" htmlFor="host-passcode">
        หน้านี้สำหรับผู้จัด · ใส่รหัส host
      </label>
      <div className="host-forge-row">
        <input id="host-passcode" data-testid="host-passcode" type="password" autoComplete="off" autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} disabled={checking} />
        <button type="submit" className="btn" data-testid="host-passcode-go" disabled={checking || !typed.trim()}>
          {checking ? 'กำลังตรวจ…' : 'เข้า'}
        </button>
      </div>
      {refused && (
        <p className="warn" role="alert" data-testid="host-passcode-error" data-reason={refused.reason}>
          {refused.message}
        </p>
      )}
      <p className="hint">ผู้เล่นไม่ต้องใช้รหัสนี้: สแกน QR บนจอแล้วเล่นได้เลย</p>
    </form>
  )
}

function HostScreen({ levelId, onPick }: { levelId: number | null; onPick: (levelId: number) => void }) {
  const { config, info } = useWallet()
  const [level, setLevel] = useState<LevelState | null | undefined>(undefined)
  const [relayer, setRelayer] = useState<RelayerStatus | null>(null)
  const [stale, setStale] = useState(false)
  /** Scores as of the previous poll, to mark rows that just changed. */
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())
  /** The line on screen after someone takes first place. */
  const [announcement, setAnnouncement] = useState('')
  /** Off until the host turns it on: a browser will not play sound before a click. */
  const [sound, setSound] = useState(false)
  const soundOn = useRef(false)
  useEffect(() => {
    soundOn.current = sound
  }, [sound])
  /** The level's shared boss fight; null when the server runs without boss mode. */
  const [raid, setRaid] = useState<RaidView | null>(null)
  const [feed, setFeed] = useState<RaidFeed>('off')
  const [bossSaid, setBossSaid] = useState<{ line: BossLine; text: string } | null>(null)
  /** Boss Rush: the last form has just fallen; the damage over the whole rush, shown for a while. */
  const [rushDone, setRushDone] = useState<RaidFighter[] | null>(null)
  /** The host closing the round from this screen, with the server's key. */
  const [closing, setClosing] = useState<{ busy: boolean; error?: string; done?: boolean }>({ busy: false })
  /** Boss mode on the server: the host can make the next level from this screen. */
  const [bossMode, setBossMode] = useState(false)
  useEffect(() => {
    void loadFeatures().then((features) => setBossMode(features.bossMode))
  }, [])
  const bossVoice = useRef<Voice | null>(null)
  useEffect(() => {
    if (levelId === null) return
    let before: RaidView | null = null
    let hide: ReturnType<typeof setTimeout> | undefined
    let hideRush: ReturnType<typeof setTimeout> | undefined
    // Lines already said in each round: a new form's opening is not said again when its first player joins.
    const said = new Set<string>()
    const stop = watchRaid(
      levelId,
      (next) => {
        setRaid(next)
        const cue = next ? raidCue(before, next, said) : null
        // A new round: the rush's last banner is over, and so is the close that brought it.
        if (next && before && next.round !== before.round) {
          setRushDone(null)
          setClosing({ busy: false })
        }
        before = next
        if (!next || !cue) return
        // The last form of a Boss Rush fell: the whole room beat every form.
        if (cue === 'defeat' && lastTier(next)) {
          setRushDone(next.rush ?? next.top)
          clearTimeout(hideRush)
          hideRush = setTimeout(() => setRushDone(null), RUSH_DONE_MS)
        }
        // The boss speaks to the room: its line on screen, and its voice when it has one.
        // In a Boss Rush it is the form this round fights who speaks.
        const cast = castBoss(next.boss, `/api/levels/${next.hash}`, next.form)
        setBossSaid({ line: cue, text: cast.lines[cue] })
        clearTimeout(hide)
        hide = setTimeout(() => setBossSaid(null), 9000)
        const url = cast.voice[cue]
        if (url && soundOn.current) {
          bossVoice.current?.stop()
          bossVoice.current = speak(url, VOICE_BUDGET_MS)
        }
      },
      setFeed,
    )
    return () => {
      stop()
      clearTimeout(hide)
      clearTimeout(hideRush)
      bossVoice.current?.stop()
      setRaid(null)
      setBossSaid(null)
      setRushDone(null)
    }
  }, [levelId])

  useEffect(() => {
    if (levelId === null) return
    let current = true
    let known = new Map<string, bigint>()
    let first = true
    let leader: string | null | undefined
    let hide: ReturnType<typeof setTimeout> | undefined
    // Only a change at the top is announced: the room hears one short line, not every score.
    const announce = async () => {
      const askedAt = performance.now()
      const line = await fetchLeaderLine()
      if (!current || !line) return
      setAnnouncement(line.text)
      clearTimeout(hide)
      hide = setTimeout(() => setAnnouncement(''), 8000)
      if (!line.audioUrl || !soundOn.current) return
      // The boss has the floor when it is speaking; the announcer follows.
      const boss = bossVoice.current
      if (boss) {
        await boss.done
        if (current) speak(line.audioUrl, VOICE_BUDGET_MS)
      } else speak(line.audioUrl, VOICE_BUDGET_MS - (performance.now() - askedAt))
    }
    const poll = async () => {
      // A hidden tab would only be throttled; skip the work until it is shown again.
      if (document.hidden) return
      const [next, status] = await Promise.all([loadLevel(config, info, levelId).catch(() => undefined), info.relayer ? loadRelayerStatus() : null])
      if (!current) return
      setRelayer(status)
      if (next === undefined) return setStale(true)
      setStale(false)
      setLevel(next)
      if (!next) return
      const scores = new Map(next.board.map((entry) => [entry.player.toLowerCase(), entry.score]))
      const changed = new Set([...scores].filter(([player, score]) => known.get(player) !== score).map(([player]) => player))
      setFresh(first ? new Set() : changed)
      known = scores
      first = false
      const top = next.board[0]?.player ?? null
      if (newLeader(leader, top)) void announce()
      leader = top
    }
    void poll()
    const timer = setInterval(() => void poll(), HOST_POLL_MS)
    return () => {
      current = false
      clearInterval(timer)
      clearTimeout(hide)
    }
  }, [config, info, levelId])

  if (levelId === null) {
    return (
      <>
        {bossMode && (
          <section className="host host-start">
            <HostForge onReady={onPick} />
          </section>
        )}
        <p className="hint panel">เลือกด่านที่จะให้ทั้งห้องเล่นพร้อมกัน แล้วเปิดหน้านี้บนโปรเจกเตอร์</p>
        <LevelList onOpen={onPick} />
      </>
    )
  }
  if (level === undefined) return <p className="busy">{stale ? 'ติดต่อ chain ไม่ได้ กำลังลองใหม่…' : 'กำลังโหลดด่าน…'}</p>
  if (level === null) return <p className="warn">ไม่มีด่านหมายเลข {levelId}</p>

  const join = joinUrl(window.location.origin, info.publicBaseUrl, levelId)
  const plays = playsInRound(level.current.pool, level.fee)
  // The boss of this round: in a Boss Rush, the form the round on chain decides.
  const fighting = raid ? bossOf(raid) : null
  // A level the server minted is closed by the server, with the same key; any other level by
  // its owner's wallet on the level page.
  const serverOwns = !!info.hostMinter && sameAddress(level.owner, info.hostMinter)
  const closableAt = level.current.startedAt + level.minRoundDuration
  const tooYoung = level.current.pool > 0n && level.chainTime < closableAt
  const closeRound = async () => {
    setClosing({ busy: true })
    try {
      await closeRoundOnServer(levelId)
      setClosing({ busy: false, done: true })
      mirrorsChanged()
    } catch (reason) {
      setClosing({ busy: false, error: reason instanceof Error ? reason.message : String(reason) })
    }
  }
  return (
    <section className="host" data-level={levelId}>
      {raid && rushDone && (
        <div className="host-rush-done" role="status" data-testid="host-rush-done">
          <p className="host-rush-title">ALL BOSSES DEFEATED</p>
          <p className="host-rush-sub">ทั้งห้องปราบบอสครบทั้ง {raid.tiers} ร่าง</p>
          <p className="eyebrow">TOP DAMAGE · รวมทุกร่าง</p>
          {rushDone.length === 0 ? (
            <p className="host-empty">ไม่มีใครตีโดน</p>
          ) : (
            <ol data-testid="host-rush-top">
              {rushDone.map((fighter, index) => (
                <li key={fighter.player} data-player={fighter.player} data-damage={fighter.damage}>
                  <span className="board-rank">{index + 1}</span>
                  <span className="mono">{shortAddress(fighter.player as Address)}</span>
                  <b>{formatHp(fighter.damage)}</b>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {raid && (
        <div className={`host-raid ${raid.defeated ? 'host-raid-down' : ''}`} data-testid="host-raid" data-feed={feed} data-seq={raid.seq} data-round={raid.round} data-form={raid.form}>
          <BossSprite seed={raid.hash} form={raid.form} className="host-raid-sprite" />
          <div className="host-raid-info">
            <p className="eyebrow">
              BOSS RAID · ทุกคนในห้องช่วยกันตี
              {raid.tiers > 1 && (
                <b className="host-raid-tier" data-testid="host-raid-tier">
                  BOSS {raid.tier}/{raid.tiers}
                </b>
              )}
            </p>
            <h2>
              <span data-testid="host-raid-name">{fighting?.name || bossName(raid.hash)}</span>
              {raid.defeated && <b className="host-raid-ko">K.O.</b>}
            </h2>
            {fighting?.personality && <p className="host-raid-personality">{fighting.personality}</p>}
            <div className="host-raid-hp" role="progressbar" aria-label="พลังชีวิตของบอส" aria-valuemin={0} aria-valuemax={raid.maxHp} aria-valuenow={raid.hp}>
              <i style={{ transform: `scaleX(${(raid.hp / raid.maxHp).toFixed(4)})` }} />
            </div>
            <p className="host-raid-numbers">
              <span data-testid="host-raid-hp">
                HP {formatHp(raid.hp)} / {formatHp(raid.maxHp)}
              </span>
              <span data-testid="host-raid-players">{raid.players} คนร่วมตี</span>
            </p>
            {bossSaid && (
              <p className="host-raid-say" role="status" data-testid="host-raid-say" data-line={bossSaid.line}>
                “{bossSaid.text}”
              </p>
            )}
          </div>
          <div className="host-raid-top">
            <p className="eyebrow">TOP DAMAGE</p>
            {raid.top.length === 0 ? (
              <p className="host-empty">ยังไม่มีใครตีโดน</p>
            ) : (
              <ol data-testid="host-raid-top">
                {raid.top.map((fighter, index) => (
                  <li key={fighter.player}>
                    <span className="board-rank">{index + 1}</span>
                    <span className="mono">{shortAddress(fighter.player as Address)}</span>
                    <b>{formatHp(fighter.damage)}</b>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
      <div className="host-join">
        <p className="eyebrow">สแกนเพื่อเล่น · ไม่ต้องมี wallet</p>
        <QrCode text={join.url} label={`QR code ไปยัง ${join.url}`} />
        <p className="host-url mono">{join.url.replace(/^https?:\/\//, '')}</p>
        {!join.reachable && (
          <p className="warn">
            มือถือเปิด localhost ของเครื่องนี้ไม่ได้ ให้เปิดหน้านี้ด้วย IP ของเครื่อง (เช่น http://192.168.x.x:4173/#/host/{levelId}) หรือตั้ง PUBLIC_BASE_URL
          </p>
        )}
        {!info.relayer && <p className="warn">server ยังไม่ได้ตั้ง relayer: ผู้เล่นต้องมี wallet และ {gasCoin(info.chainId)} เอง</p>}
      </div>
      <div className="host-board">
        <p className="eyebrow">LEVEL #{levelId} · รอบ {level.round + 1}</p>
        <h2>{level.title}</h2>
        {announcement && (
          <p className="host-announce" role="status" data-testid="host-announce">
            {announcement}
          </p>
        )}
        <dl className="host-stats">
          <div>
            <dt>เงินรางวัล</dt>
            <dd data-testid="host-pool">{formatUsdt(level.current.pool)} USDT</dd>
          </div>
          <div>
            <dt>เล่นไปแล้ว</dt>
            <dd data-testid="host-plays">{plays} ครั้ง</dd>
          </div>
        </dl>
        {level.board.length === 0 ? (
          <p className="host-empty">ยังไม่มีคะแนน ใครจะเป็นคนแรก?</p>
        ) : (
          <ol className="host-ranks">
            {level.board.map((entry, index) => (
              <li key={entry.player} className={fresh.has(entry.player.toLowerCase()) ? 'fresh' : ''}>
                <span className="board-rank">{index + 1}</span>
                <span className="mono">{shortAddress(entry.player)}</span>
                <b>{entry.score.toString()}</b>
              </li>
            ))}
          </ol>
        )}
        <p className="host-foot" role="status">
          {stale ? 'ติดต่อ chain ไม่ได้ ข้อมูลอาจไม่ใช่ล่าสุด · ' : ''}
          อัปเดตทุก {HOST_POLL_MS / 1000} วินาที · แสดง 10 อันดับแรก
          {raid ? ` · บอส: ${feed === 'stream' ? 'สด (stream)' : 'ถามทุก 1 วินาที'}` : ''}
        </p>
        <button
          type="button"
          className="btn btn-small btn-ghost"
          aria-pressed={sound}
          data-testid="host-sound"
          onClick={() => {
            // The click is what lets the browser play sound later, with nobody at the keyboard.
            if (!sound) void resumeAudio()
            setSound(!sound)
          }}
        >
          {raid ? (sound ? '🔊 เสียงบอสและประกาศอันดับ 1: เปิด' : '🔇 เสียงบอสและประกาศอันดับ 1: ปิด') : sound ? '🔊 เสียงประกาศอันดับ 1: เปิด' : '🔇 เสียงประกาศอันดับ 1: ปิด'}
        </button>
        {serverOwns ? (
          <div className="host-close">
            <button type="button" className="btn btn-small" data-testid="host-close-round" disabled={closing.busy || closing.done || level.current.pool === 0n || tooYoung} onClick={() => void closeRound()}>
              {closing.busy ? 'กำลังปิดรอบ…' : raid ? 'ปิดรอบ + บอสใหม่' : 'ปิดรอบ'}
            </button>
            <p className="host-foot" data-testid="host-close-note">
              {closing.done
                ? 'ปิดรอบแล้ว รอบใหม่กำลังเริ่ม'
                : level.current.pool === 0n
                  ? 'ปิดรอบได้เมื่อมีคนจ่ายเล่นในรอบนี้แล้ว'
                  : tooYoung
                    ? `ปิดรอบได้หลัง ${new Date(Number(closableAt) * 1000).toLocaleTimeString()}`
                    : `คะแนนสูงสุดของรอบได้เงินรางวัล · server ปิดรอบด้วย wallet ${shortAddress(info.hostMinter as Address)} ซึ่งจ่ายค่า gas`}
            </p>
            {closing.error && (
              <p className="warn" data-testid="host-close-error">
                ปิดรอบไม่สำเร็จ: {closing.error}
              </p>
            )}
          </div>
        ) : (
          raid?.defeated && <p className="host-foot">ปิดรอบได้ที่หน้าด่าน ด้วย wallet ที่ถือ NFT ของด่านนี้</p>
        )}
        <SolanaMirrors levelId={levelId} watch={level.round} className="host-foot" />
        {relayer && (
          <p className={relayer.low ? 'warn host-relayer' : 'host-foot host-relayer'} data-testid="relayer-balance" data-low={relayer.low}>
            relayer {shortAddress(relayer.address)} · {formatCoin(BigInt(relayer.balanceWei))} {gasCoin(info.chainId)}
            {relayer.low ? ` · ต่ำกว่า ${formatCoin(BigInt(relayer.lowBalanceWei))} เติมก่อนที่ guest จะเล่นไม่ได้` : ''}
          </p>
        )}
        {relayer?.usdt && (
          <p className={relayer.usdt.low || !relayer.usdt.approved || !relayer.usdt.appointed ? 'warn host-relayer' : 'host-foot host-relayer'} data-testid="relayer-usdt" data-low={relayer.usdt.low}>
            relayer ออกค่าเล่นให้ guest ({formatUsdt(BigInt(relayer.usdt.fee))} USDT ต่อรอบ คนละไม่เกิน {relayer.usdt.playsPerGuest} รอบ) · มี {formatUsdt(BigInt(relayer.usdt.balance))} USDT ·{' '}
            <b data-testid="relayer-plays-left">เหลือเล่นได้อีกประมาณ {relayer.usdt.playsLeft} รอบ</b> (gas พอ {relayer.usdt.playsLeftByGas} รอบ · USDT พอ {relayer.usdt.playsLeftByUsdt} รอบ)
            {relayer.usdt.low ? ' · ต่ำกว่า 0.01 USDT เติม USDT ให้ relayer (just mainnet-swap) ก่อนที่ guest จะเล่นไม่ได้' : ''}
            {!relayer.usdt.approved ? ' · vault ยังไม่ได้รับอนุมัติ: รัน just mainnet-approve' : ''}
            {!relayer.usdt.appointed ? ' · vault ยังไม่ได้ตั้ง relayer ตัวนี้ (setRelayer)' : ''}
          </p>
        )}
      </div>
      {bossMode && <HostForge onReady={onPick} />}
    </section>
  )
}
