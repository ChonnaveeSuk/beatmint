import { txUrl } from './format'
import type { TxState } from './wallet'

const PHASE_TEXT = { wallet: 'รอยืนยันใน wallet…', pending: 'ส่งแล้ว รอ chain ยืนยัน…', success: 'สำเร็จ', failed: 'ล้มเหลว' }

/** One line that follows a transaction: waiting for the wallet, pending, done or failed, with an explorer link on testnet. */
export function TxStatus({ state, explorerUrl }: { state: TxState; explorerUrl: string }) {
  if (state.phase === 'idle') return null
  const link = 'hash' in state && state.hash ? txUrl(explorerUrl, state.hash) : null
  return (
    <p className={`tx tx-${state.phase}`} role="status" data-tx={state.phase}>
      <b>{state.label}</b> · {PHASE_TEXT[state.phase]}
      {state.phase === 'failed' && `: ${state.message}`}
      {link && (
        <>
          {' · '}
          <a href={link} target="_blank" rel="noreferrer">
            ดูบน KubScan
          </a>
        </>
      )}
    </p>
  )
}
