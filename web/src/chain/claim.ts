/**
 * The player's own signature on a score request. The server only checks and signs a run
 * when the wallet that paid for the play asks, so nobody can use up someone else's play.
 * Mirrors `signer.rs` on the server.
 */
import { keccak256 } from 'viem'

type Hex = `0x${string}`

export interface InputEvent {
  tMs: number
  lane: number
}

/** keccak256 over the presses, each packed as a big-endian int32 time and one byte of lane. */
export function logHash(log: readonly InputEvent[]): Hex {
  const bytes = new Uint8Array(log.length * 5)
  const view = new DataView(bytes.buffer)
  log.forEach((event, index) => {
    if (!Number.isInteger(event.tMs) || event.tMs < -(2 ** 31) || event.tMs >= 2 ** 31) throw new Error('press time out of range')
    if (!Number.isInteger(event.lane) || event.lane < 0 || event.lane > 255) throw new Error('lane out of range')
    view.setInt32(index * 5, event.tMs)
    view.setUint8(index * 5 + 4, event.lane)
  })
  return keccak256(bytes)
}

/** What the player signs to ask for a score: this play, this level, exactly these presses. */
export function scoreClaimTypedData(deployment: { chainId: number; vault: Hex }, playId: number, levelId: number, log: readonly InputEvent[]) {
  return {
    domain: { name: 'BeatMint', version: '1', chainId: deployment.chainId, verifyingContract: deployment.vault },
    types: {
      ScoreClaim: [
        { name: 'playId', type: 'uint256' },
        { name: 'levelId', type: 'uint256' },
        { name: 'logHash', type: 'bytes32' },
      ],
    },
    primaryType: 'ScoreClaim',
    message: { playId: BigInt(playId), levelId: BigInt(levelId), logHash: logHash(log) },
  } as const
}
