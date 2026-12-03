/**
 * Downloading a level's song. The server keeps a much smaller Opus copy next to the
 * original; browsers that can decode it get that one, the rest get the original.
 */

const NO_OPUS = 'beatmint.noOpus'
const OPUS_TYPE = 'audio/webm; codecs="opus"'

export interface AudioDeps<Decoded> {
  /** Downloads the song; `opus` asks for the smaller copy. */
  fetchAudio: (hash: string, format?: 'opus') => Promise<ArrayBuffer>
  decode: (bytes: ArrayBuffer) => Promise<Decoded>
  /** `HTMLMediaElement.canPlayType`: '' means no. */
  canPlayType: (type: string) => string
  store?: Pick<Storage, 'getItem' | 'setItem'>
}

/** Whether to try the Opus copy: the browser says it can, and it has not failed here before. */
export function wantsOpus(deps: Pick<AudioDeps<unknown>, 'canPlayType' | 'store'>): boolean {
  try {
    if (deps.store?.getItem(NO_OPUS)) return false
    return deps.canPlayType(OPUS_TYPE) !== ''
  } catch {
    return false
  }
}

/**
 * The decoded song and which copy it came from. A failed Opus download or decode falls
 * back to the original, and is remembered so this browser does not try it again.
 */
export async function loadLevelAudio<Decoded>(hash: string, deps: AudioDeps<Decoded>): Promise<{ decoded: Decoded; format: 'opus' | 'original'; bytes: number }> {
  if (wantsOpus(deps)) {
    try {
      const bytes = await deps.fetchAudio(hash, 'opus')
      return { decoded: await deps.decode(bytes.slice(0)), format: 'opus', bytes: bytes.byteLength }
    } catch {
      try {
        deps.store?.setItem(NO_OPUS, '1')
      } catch {
        // storage unavailable: it will simply be tried again next time
      }
    }
  }
  const bytes = await deps.fetchAudio(hash)
  return { decoded: await deps.decode(bytes.slice(0)), format: 'original', bytes: bytes.byteLength }
}
