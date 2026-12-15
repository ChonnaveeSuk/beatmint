import { useEffect, useState } from 'react'
import { txUrl } from './format'
import { type Mirror, fetchMirrors, nextPollMs, onMirrorsChanged, shownMirrors, solanaTxUrl } from './solana'
import { useWallet } from './wallet'

const EVENT_TEXT = { mint: 'Mint', close: 'ปิดรอบ' }

/**
 * The level's mints and closed rounds as they were written to Solana devnet: for each, the
 * link to the KUB transaction and, beside it, the link to its memo on Solscan. Shows
 * nothing, and asks the server nothing, while the mirror is off (the default).
 */
export function SolanaMirrors({ levelId, watch, className = 'hint' }: { levelId: number; watch?: unknown; className?: string }) {
  const { info } = useWallet()
  const solana = info.solana
  const [mirrors, setMirrors] = useState<Mirror[]>([])

  useEffect(() => {
    if (!solana) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      clearTimeout(timer)
      const next = await fetchMirrors(levelId)
      if (!current) return
      setMirrors(next)
      timer = setTimeout(() => void load(), nextPollMs(next))
    }
    void load()
    const stop = onMirrorsChanged(() => void load())
    return () => {
      current = false
      clearTimeout(timer)
      stop()
    }
  }, [solana, levelId, watch])

  if (!solana || mirrors.length === 0) return null
  return (
    <p className={`${className} solana-mirrors`} data-testid="solana-mirrors">
      <b>CROSS-CHAIN</b> · บันทึกซ้ำบน Solana {solana.cluster}
      {shownMirrors(mirrors).map((mirror) => {
        const kub = txUrl(info.explorerUrl, mirror.kubTx)
        return (
          <span key={`${mirror.event}-${mirror.kubTx}`} className="solana-mirror" data-event={mirror.event} data-status={mirror.status}>
            {' · '}
            {EVENT_TEXT[mirror.event] ?? mirror.event}:{' '}
            {kub && (
              <>
                <a href={kub} target="_blank" rel="noreferrer">
                  KubScan
                </a>
                {' + '}
              </>
            )}
            {mirror.status === 'confirmed' && mirror.signature ? (
              <a href={solanaTxUrl(solana, mirror.signature)} target="_blank" rel="noreferrer" data-testid="solscan-link">
                Solscan
              </a>
            ) : mirror.status === 'pending' ? (
              'กำลังบันทึกลง Solana…'
            ) : (
              'Solana ยังไม่ได้บันทึก (KUB สำเร็จตามปกติ)'
            )}
          </span>
        )
      })}
    </p>
  )
}
