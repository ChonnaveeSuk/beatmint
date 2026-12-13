/**
 * A very short buzz of the phone on a hit (navigator.vibrate). Display only, like the
 * effects: nothing here is read by the judge. Browsers without it (iPhone Safari, desktops)
 * are skipped without a word, and so is a page the player has not touched yet, where Chrome
 * would refuse the call and log a warning.
 */

/** Long enough to feel, short enough not to blur into the next hit. */
export const BUZZ_MS = 12

/** The part of `navigator` this uses. */
export interface Vibrator {
  vibrate?: (pattern: number) => boolean
  userActivation?: { hasBeenActive: boolean }
}

export class Haptics {
  private enabled: boolean
  private readonly device: Vibrator | undefined

  constructor(enabled: boolean, device: Vibrator | undefined = typeof navigator === 'undefined' ? undefined : navigator) {
    this.enabled = enabled
    this.device = device
  }

  /** True when this browser can vibrate at all. */
  get supported(): boolean {
    return typeof this.device?.vibrate === 'function'
  }

  setEnabled(on: boolean): void {
    this.enabled = on
  }

  /** One buzz of `BUZZ_MS`; false when it was skipped. Never throws. */
  buzz(): boolean {
    const device = this.device
    if (!this.enabled || !device || typeof device.vibrate !== 'function') return false
    if (device.userActivation && !device.userActivation.hasBeenActive) return false
    try {
      return device.vibrate(BUZZ_MS)
    } catch {
      return false
    }
  }
}

/** Whether this browser can vibrate, for the settings screen. */
export function canVibrate(): boolean {
  return new Haptics(true).supported
}
