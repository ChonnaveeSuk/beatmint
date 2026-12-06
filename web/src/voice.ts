/**
 * The announcer's voice. A spoken line is worth hearing only while the screen it belongs to
 * is fresh, so one that cannot start within the budget is dropped and the text stands alone.
 */
import { audioContext } from './audio'

/** From the moment the line is asked for to the latest moment its voice may start. */
export const VOICE_BUDGET_MS = 4000

export type VoiceOutcome = 'played' | 'skipped' | 'failed' | 'stopped'

/** What `speak` needs from the outside world; replaced in tests. */
export interface VoiceIo<Sound> {
  now(): number
  load(url: string, signal: AbortSignal): Promise<ArrayBuffer>
  decode(bytes: ArrayBuffer): Promise<Sound>
  /** Starts the sound; returns a function that silences it. */
  play(sound: Sound): () => void
}

export interface Voice {
  /** Silences the line, or keeps it from starting. */
  stop(): void
  done: Promise<VoiceOutcome>
}

const browserIo: VoiceIo<AudioBuffer> = {
  now: () => performance.now(),
  load: async (url, signal) => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`voice: HTTP ${response.status}`)
    return response.arrayBuffer()
  },
  decode: (bytes) => audioContext().decodeAudioData(bytes),
  play: (sound) => {
    const context = audioContext()
    const source = context.createBufferSource()
    source.buffer = sound
    source.connect(context.destination)
    source.start()
    return () => {
      try {
        source.stop()
      } catch {
        // Already ended.
      }
    }
  },
}

/**
 * Fetches and plays the line at `url`. `budgetMs` is how long from now it may take to start:
 * past that the download is abandoned, and a line that arrives late is not played.
 */
export function speak<Sound = AudioBuffer>(url: string, budgetMs: number, io: VoiceIo<Sound> = browserIo as unknown as VoiceIo<Sound>): Voice {
  const startedAt = io.now()
  const abort = new AbortController()
  let stopped = false
  let silence: (() => void) | null = null
  const timer = setTimeout(() => abort.abort(), Math.max(0, budgetMs))
  const done = (async (): Promise<VoiceOutcome> => {
    if (budgetMs <= 0) return 'skipped'
    try {
      const sound = await io.decode(await io.load(url, abort.signal))
      if (stopped) return 'stopped'
      if (io.now() - startedAt > budgetMs) return 'skipped'
      silence = io.play(sound)
      return 'played'
    } catch {
      if (stopped) return 'stopped'
      return abort.signal.aborted ? 'skipped' : 'failed'
    } finally {
      clearTimeout(timer)
    }
  })()
  // For the end-to-end tests, which cannot hear.
  if (typeof document !== 'undefined') void done.then((outcome) => (document.documentElement.dataset.voice = outcome))
  return {
    stop: () => {
      stopped = true
      abort.abort()
      silence?.()
    },
    done,
  }
}

/**
 * The player whose arrival at the top should be announced on the host screen, or null.
 * `previous` is undefined before the first look at the board: whoever leads then is not news.
 */
export function newLeader(previous: string | null | undefined, current: string | null): string | null {
  if (previous === undefined || current === null) return null
  return previous?.toLowerCase() === current.toLowerCase() ? null : current
}
