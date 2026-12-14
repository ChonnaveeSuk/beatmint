import { useEffect, useRef, useState } from 'react'
import { audioContext } from '../audio'
import { BossFight, type BossCast, type BossLine, type BossOutcome, type RageState, bossName, bossSprite, drawSprite, formatHp, hurtSprite, rageState } from '../boss'
import { type Voice, speak } from '../voice'
import { BossSprite } from '../BossSprite'
import { type Level, LiveJudge, type Summary, bossHp, hitDamage } from '../engine'
import { OpeningMisses, formatAccuracy, shortAddress, songProgress } from '../game/hud'
import { Haptics } from '../game/haptics'
import { PauseGuard } from '../game/pause'
import { SongClock } from '../game/clock'
import { GRADE_LABELS, LANE_KEYS } from '../game/lanes'
import { Sfx, comboMilestone, comboStep, countdownDigit } from '../game/sfx'
import { Stage } from '../game/stage'
import { ClockStepMeter, type ClockStepStats, type DelayStats, delayStats, formatMs, timingStats } from '../game/timing'
import { type EffectsLevel, type Settings, effectsLevel } from '../settings'

const KEY_LANES: Record<string, number> = { KeyD: 0, KeyF: 1, KeyJ: 2, KeyK: 3 }
const LEAD_IN_MS = 2500
const TAIL_MS = 700

export interface HitRecord {
  lane: number
  grade: number
  deltaMs: number
}

export interface PlayResult {
  summary: Summary
  hits: HitRecord[]
  /** Every key press with its judged timestamp; the server replays this to verify the score. */
  inputLog: { tMs: number; lane: number }[]
  /** Set by the game itself from how the run was started; such runs are never sent for signing. */
  auto: boolean
  debug: boolean
  /** How the fight with the level's boss ended; absent when boss mode is off. */
  boss?: BossOutcome
}

/** The boss of the level being played. */
export type BossInfo = BossCast

/** A line of the boss stays on screen this long. */
const BOSS_SAY_MS = 3600
/** A voice that cannot start within this of its moment is dropped; the text stands alone. */
const BOSS_VOICE_BUDGET_MS = 2500

/** What the side panel says about the level, when known. */
export interface LevelInfo {
  /** The prompt the song was made from. */
  prompt?: string
  creator?: string
  /** NFT id, once the level is minted. */
  levelId?: number
}

/** How long the "press when the note touches the line" hint stays up. */
const HINT_MS = 6000
/** The boss bursting into pixels takes this long; its box is see-through meanwhile. */
const EXPLOSION_MS = 1600

interface Props {
  title: string
  info?: LevelInfo
  buffer: AudioBuffer
  level: Level
  settings: Settings
  /** Offset to apply, already resolved from calibration or the reported output latency. */
  offsetMs: number
  /** Plays every note perfectly; for checking the pipeline and for attract mode. */
  auto: boolean
  /** Set when boss mode is on: the level's boss is fought during the run. */
  boss?: BossInfo
  onDone: (result: PlayResult) => void
  onQuit: () => void
  /** The sound effects button: the new setting, to be remembered. The run goes on. */
  onSfx?: (on: boolean) => void
  /** The "ลูกเล่น" button: the new level, to be remembered. The run goes on. */
  onEffects?: (level: EffectsLevel) => void
}

export function Play({ title, info, buffer, level, settings, offsetMs, auto, boss, onDone, onQuit, onSfx, onEffects }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const progress = useRef<HTMLElement>(null)
  // The side panels are written to directly, not through React state: they change many
  // times a second and must cost nothing in the frame that draws the notes.
  const hud = useRef<Record<'score' | 'combo' | 'accuracy' | 'perfect' | 'great' | 'good' | 'miss', HTMLElement | null>>({
    score: null,
    combo: null,
    accuracy: null,
    perfect: null,
    great: null,
    good: null,
    miss: null,
  })
  // The boss's bar and effects, written to directly for the same reason.
  const bossUi = useRef<Record<'box' | 'sprite' | 'hurt' | 'bar' | 'hp' | 'flash' | 'lost' | 'warning' | 'say', HTMLElement | null>>({ box: null, sprite: null, hurt: null, bar: null, hp: null, flash: null, lost: null, warning: null, say: null })
  const fighting = !!boss
  // Read when the run starts; a boss does not change during a run.
  const bossCast = useRef(boss)
  const bossTitle = boss ? (boss.name ?? bossName(level.hash)) : ''
  // The form of a Boss Rush raid: a later form is drawn grown, with horns or a crown.
  const form = boss?.rush?.form ?? 1
  const [hint, setHint] = useState(false)
  const callbacks = useRef({ onDone, onQuit })
  useEffect(() => {
    callbacks.current = { onDone, onQuit }
  })
  // Sound effects go on and off in the middle of a run, without restarting it.
  const sfxOn = useRef(settings.sfx)
  const sfxRef = useRef<Sfx | null>(null)
  useEffect(() => {
    sfxOn.current = settings.sfx
    sfxRef.current?.setEnabled(settings.sfx)
  }, [settings.sfx])
  // Full effects or the light set, switched in the middle of a run too.
  const [reducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const effects = effectsLevel(settings, reducedMotion)
  const fullEffects = useRef(effects === 'full')
  const stageRef = useRef<Stage | null>(null)
  useEffect(() => {
    fullEffects.current = effects === 'full'
    stageRef.current?.setMotion(effects === 'full')
  }, [effects])
  // The buzz on a hit, likewise.
  const vibrateOn = useRef(settings.vibrate)
  const hapticsRef = useRef<Haptics | null>(null)
  useEffect(() => {
    vibrateOn.current = settings.vibrate
    hapticsRef.current?.setEnabled(settings.vibrate)
  }, [settings.vibrate])
  const [recent, setRecent] = useState<HitRecord[]>([])
  const [allDeltas, setAllDeltas] = useState<number[]>([])
  const [renderer, setRenderer] = useState('')
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [clockStep, setClockStep] = useState<ClockStepStats>({ windows: 0, minMs: 0, medianMs: 0, maxMs: 0 })
  const [strays, setStrays] = useState(0)
  const [frameTime, setFrameTime] = useState<DelayStats>(delayStats([]))
  const [inputDelay, setInputDelay] = useState<{ key: DelayStats; touch: DelayStats }>({ key: delayStats([]), touch: delayStats([]) })

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    let cleanup = () => {}

    /** Full effects now; read when each effect starts, as the player may switch mid-run. */
    const motion = () => fullEffects.current
    const touch = window.matchMedia('(pointer: coarse)').matches
    let wide = false
    const onLayout = (geometry: { wide: boolean; fieldWidth: number }) => {
      wide = geometry.wide
      root.current?.classList.toggle('play-wide', geometry.wide)
      root.current?.style.setProperty('--field', `${geometry.fieldWidth}px`)
    }
    Stage.create(element, level.beatmap, settings.travelMs, { keyLabels: !touch, motion: motion(), touch, onLayout, topInset: fighting ? 78 : 0 })
      .then((stage) => {
        if (disposed) {
          stage.destroy()
          return
        }
        setRenderer(stage.rendererName)
        stageRef.current = stage
        stage.setMotion(motion())
        const notes = level.beatmap.notes
        const judge = new LiveJudge(level.json)
        const context = audioContext()
        const clock = new SongClock(context, settings.preciseClock)
        const sfx = new Sfx(context, sfxOn.current)
        sfxRef.current = sfx
        const haptics = new Haptics(vibrateOn.current)
        hapticsRef.current = haptics
        // The visualiser listens to the song only; it is never part of what is heard or judged.
        // Made even with the light set, which may be switched to full mid-run.
        const analyser: AnalyserNode | null = context.createAnalyser()
        if (analyser) {
          analyser.fftSize = 256
          analyser.smoothingTimeConstant = 0.82
        }
        const bins = analyser ? new Uint8Array(analyser.frequencyBinCount) : null
        const opening = new OpeningMisses()
        let hintTimer = 0
        const shown = { score: -1, combo: -1 }
        const panel = hud.current
        /** Rewrites accuracy and the four counts; called when a note is judged, not every frame. */
        const judgedChanged = () => {
          if (!wide) return
          const now = JSON.parse(judge.summary()) as Summary
          const total = now.perfect + now.great + now.good + now.miss
          if (panel.accuracy) panel.accuracy.textContent = formatAccuracy(now.accuracyBp, total)
          if (panel.perfect) panel.perfect.textContent = String(now.perfect)
          if (panel.great) panel.great.textContent = String(now.great)
          if (panel.good) panel.good.textContent = String(now.good)
          if (panel.miss) panel.miss.textContent = String(now.miss)
        }
        let lastCombo = 0
        let lastDigit: number | null = null
        /** The wide screen's combo number jumps on the next frame: another ten in a row. */
        let panelJump = false
        /** After anything that can change the combo: every 10 in a row the number jumps with
         * a sound, and at 50, 100, ... a banner too. */
        const comboChanged = (now: number) => {
          const step = comboStep(lastCombo, judge.combo)
          const mark = comboMilestone(lastCombo, judge.combo)
          lastCombo = judge.combo
          if (step) {
            sfx.play('combo')
            stage.comboPop(now)
            panelJump = true
          }
          if (mark) stage.celebrate(mark, now)
        }
        const party = bossCast.current?.raid
        const fight = fighting ? (party ? new BossFight(party.maxHp, party.damage) : new BossFight(bossHp(level.json))) : null
        if (fight?.defeated) root.current?.classList.add('boss-down')
        const bossParts = bossUi.current
        const showHp = () => {
          if (!fight) return
          if (bossParts.bar) bossParts.bar.style.transform = `scaleX(${fight.share.toFixed(4)})`
          if (bossParts.hp) bossParts.hp.textContent = `${formatHp(fight.hp)} / ${formatHp(fight.maxHp)}`
        }
        showHp()
        let rage: RageState = 'calm'
        // The boss bobs and the warning blinks as a function of the song time, like the notes.
        const pulse = { bob: -1, blink: -1 }
        const bossPulse = (now: number) => {
          if (!fight || !motion()) return
          const bob = fight.defeated ? 0 : Math.floor(now / (rage === 'rage' ? 140 : 550)) & 1
          if (bob !== pulse.bob && bossParts.sprite) {
            pulse.bob = bob
            bossParts.sprite.style.transform = bob ? 'translateY(-3px)' : ''
          }
          const blink = rage === 'warning' ? Math.floor(now / 190) & 1 : 0
          if (blink !== pulse.blink && bossParts.warning) {
            pulse.blink = blink
            bossParts.warning.style.opacity = blink ? '0.4' : ''
          }
        }
        /** A hit lands on the boss: the bar drops, the boss flinches, and it may fall. */
        // What the boss says: text in a bubble under its bar, and its voice when it has one.
        let saying: ReturnType<typeof setTimeout> | undefined
        let bossVoice: Voice | null = null
        let saidHalf = !!fight && fight.share <= 0.5
        const bossSay = (line: BossLine) => {
          const cast = bossCast.current
          const bubble = bossParts.say
          if (!fight || !cast || !bubble) return
          bubble.textContent = cast.lines[line]
          bubble.dataset.line = line
          bubble.hidden = false
          clearTimeout(saying)
          saying = setTimeout(() => (bubble.hidden = true), BOSS_SAY_MS)
          bossVoice?.stop()
          const url = cast.voice[line]
          bossVoice = url && settings.voice ? speak(url, BOSS_VOICE_BUDGET_MS) : null
        }
        const stopBossTalk = () => {
          clearTimeout(saying)
          bossVoice?.stop()
        }
        bossSay('opening')
        // The red boss of a hit is drawn once, as a picture laid over the boss: blinking it
        // is a change of opacity, which costs the page nothing to draw.
        if (fight && bossParts.hurt) {
          const red = document.createElement('canvas')
          drawSprite(red, hurtSprite(bossSprite(level.hash, form)))
          bossParts.hurt.style.backgroundImage = `url(${red.toDataURL()})`
        }
        // The last flinch is cut short by the next, so a fast run never piles them up.
        let hurt: Animation | undefined
        let blink: Animation | undefined
        let exploding: ReturnType<typeof setTimeout> | undefined
        /** The boss bursts into its pixels, drawn by the stage where the sprite stood. */
        const bossExplode = (now: number) => {
          const sprite = bossParts.sprite?.querySelector('canvas')
          if (!motion() || !sprite) return
          stage.explode(bossSprite(level.hash, form), sprite.getBoundingClientRect(), now)
          root.current?.classList.add('boss-exploding', 'boss-gone')
          exploding = setTimeout(() => root.current?.classList.remove('boss-exploding'), EXPLOSION_MS)
        }
        /** A hit lands on the boss: the bar drops, the damage rises from the lane, the boss
         * flinches and blinks red, and it may fall. Hits after its fall still count (the
         * outcome's damage keeps adding up, as it always has) but show nothing more. */
        const bossHit = (lane: number, grade: number, now: number) => {
          if (!fight) return
          const wasDown = fight.defeated
          const damage = hitDamage(grade)
          const felled = fight.hit(damage)
          if (!saidHalf && !felled && fight.share <= 0.5) {
            saidHalf = true
            bossSay('half')
          }
          showHp()
          if (wasDown) return
          stage.damage(lane, damage, now)
          hurt?.cancel()
          blink?.cancel()
          if (felled) {
            root.current?.classList.add('boss-down')
            stage.cheer(now)
            bossExplode(now)
            return
          }
          // Red for the first 70 ms, then back to its own colours; it flinches with full motion.
          blink = bossParts.hurt?.animate([{ opacity: 1 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }], { duration: 170 })
          if (motion()) hurt = bossParts.sprite?.animate([{ transform: 'translate(4px, -3px) scale(0.84)' }, { transform: 'translate(0, 0) scale(1)' }], { duration: 170, easing: 'ease-out' })
        }
        /** A miss is the boss's turn: the screen gives a short jolt, then the boss lunges and
         * the screen flashes red, and the combo is gone. */
        const bossAttack = (now: number, comboLost: number) => {
          if (!fight) return
          bossParts.flash?.animate([{ opacity: motion() ? 0.55 : 0.28 }, { opacity: 0 }], { duration: 280, easing: 'ease-out' })
          if (comboLost >= 2 && bossParts.lost) {
            bossParts.lost.textContent = `COMBO ${comboLost} หาย!`
            bossParts.lost.animate([{ opacity: 1, transform: 'translateY(0)' }, { opacity: 1, transform: 'translateY(-6px)', offset: 0.7 }, { opacity: 0, transform: 'translateY(-14px)' }], { duration: 900, easing: 'ease-out' })
          }
          if (!motion()) return
          // A light jolt of 140 ms (the stage's shake), the boss's lunge right behind it.
          stage.shake(now, 6)
          bossParts.box?.animate([{ transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(-2px)' }, { transform: 'translateX(0)' }], { duration: 140 })
          bossParts.sprite?.animate([{ transform: 'translateY(0) scale(1)' }, { transform: 'translateY(18px) scale(1.35)', offset: 0.35 }, { transform: 'translateY(0) scale(1)' }], { duration: 260, delay: 60, easing: 'ease-out' })
        }
        const hits: HitRecord[] = []
        const inputLog: PlayResult['inputLog'] = []
        let autoNext = 0
        // How long each input waited between happening and reaching this code. With the
        // default clock a press is judged when it gets here, so this wait reads as lateness;
        // the precise clock judges it at the moment it happened instead.
        const delays = { key: [] as number[], touch: [] as number[] }
        // Development builds only: from each input event to the moment its sound was started
        // (fromEvent), and the part of that spent in this page's own handler (inHandler).
        const sfxLatency: { fromEvent: number; inHandler: number }[] = []
        let pressEvent: { stamp: number; handled: number } | null = null
        const arrived = (kind: 'key' | 'touch', event: Event) => {
          const now = performance.now()
          if (import.meta.env.DEV) pressEvent = { stamp: event.timeStamp, handled: now }
          delays[kind].push(now - event.timeStamp)
          if (settings.debug) setInputDelay({ key: delayStats(delays.key), touch: delayStats(delays.touch) })
        }
        let finished = false

        /** `perfMs`: when it happened on the performance clock (an event's timeStamp). */
        const songNow = (perfMs: number) => clock.nowMs(perfMs) - offsetMs

        const guard = new PauseGuard({
          isHidden: () => document.hidden,
          suspendAudio: () => void context.suspend(),
          resumeAudio: () => void context.resume(),
          onChange: (isPaused) => {
            meter.interrupt()
            setPaused(isPaused)
          },
        })
        const onVisibility = () => guard.visibilityChanged()
        const onBlur = () => guard.pause()
        const onAudioState = () => {
          if (context.state !== 'running' && !finished) guard.audioStopped()
        }

        // How coarse the audio clock is on this device; shown in the debug panel.
        const meter = new ClockStepMeter()
        let frames = 0

        /** Judges a press; returns the grade of the note it hit, or -1 for a stray tap. */
        const press = (lane: number, tMs: number): number => {
          inputLog.push({ tMs, lane })
          stage.press(lane, tMs)
          const hit = judge.press(tMs, lane)
          if (!hit) {
            // A stray tap: nothing is spent, a few points come off.
            if (settings.debug) setStrays(judge.strays)
            return -1
          }
          const record = { lane, grade: hit.grade, deltaMs: hit.deltaMs }
          const note = hit.note
          hit.free()
          // Heard first, before anything is drawn: the sound is a buffer made before the song.
          sfx.grade(record.grade)
          if (import.meta.env.DEV && pressEvent) {
            const now = performance.now()
            sfxLatency.push({ fromEvent: now - pressEvent.stamp, inHandler: now - pressEvent.handled })
            pressEvent = null
          }
          if (fight && !fight.defeated) {
            // The boss groans (at most every 300 ms), or bursts with the fanfare of its fall.
            sfx.play(fight.hp <= hitDamage(record.grade) ? 'boss-defeated' : 'boss-hurt')
          }
          stage.hit(note, record.grade, tMs)
          bossHit(lane, record.grade, tMs)
          comboChanged(tMs)
          hits.push(record)
          if (opening.hit()) {
            window.clearTimeout(hintTimer)
            setHint(false)
          }
          judgedChanged()
          if (settings.debug) {
            setRecent(hits.slice(-10).reverse())
            setAllDeltas(hits.map((h) => h.deltaMs))
          }
          return record.grade
        }

        const onKeyDown = (event: KeyboardEvent) => {
          if (event.code === 'Escape') {
            callbacks.current.onQuit()
            return
          }
          if (event.repeat || finished) return
          // The key that un-pauses must not also count as a press.
          if (guard.resume()) {
            event.preventDefault()
            return
          }
          const lane = KEY_LANES[event.code]
          // Leave browser shortcuts such as Ctrl+D alone.
          if (lane === undefined || event.ctrlKey || event.metaKey || event.altKey) return
          event.preventDefault()
          arrived('key', event)
          press(lane, Math.round(songNow(event.timeStamp)))
        }
        // Every finger is its own pointer, so chords and rolls across lanes all register.
        const onPointerDown = (event: PointerEvent) => {
          event.preventDefault()
          if (finished || guard.resume()) return
          const x = event.clientX - element.getBoundingClientRect().left
          const lane = event.pointerType === 'touch' ? stage.laneNear(x) : stage.laneAt(x)
          if (lane === undefined) return
          arrived('touch', event)
          // A finger that hits a note feels it, after its sound has started.
          if (press(lane, Math.round(songNow(event.timeStamp))) >= 0) haptics.buzz()
        }
        // Keep the browser's own touch gestures (scroll, pinch, double-tap zoom, long-press
        // menu) from firing in the middle of a song.
        const block = (event: Event) => event.preventDefault()
        const blocked = ['touchstart', 'touchmove', 'touchend', 'gesturestart', 'contextmenu', 'dblclick'] as const
        for (const type of blocked) element.addEventListener(type, block, { passive: false })
        document.documentElement.classList.add('playing')

        // Development builds only: time spent in this callback per frame, for `just shots`.
        let frameCost: number[] | null = null
        // Debug panel: time between frames over the last second or so, to check for 60 fps
        // on the machine and screen the game will really run on.
        let lastFrameAt = 0
        const frameGaps: number[] = []
        stage.onFrame(() => {
          if (finished) return
          const perfNow = performance.now()
          if (settings.debug && !guard.paused) {
            if (lastFrameAt) frameGaps.push(perfNow - lastFrameAt)
            if (frameGaps.length >= 90) setFrameTime(delayStats(frameGaps.splice(0)))
          }
          lastFrameAt = guard.paused ? 0 : perfNow
          if (settings.debug && !guard.paused) {
            meter.sample(context.currentTime * 1000)
            if (++frames % 60 === 0) setClockStep(meter.stats())
          }
          const now = songNow(perfNow)
          if (auto) {
            while (autoNext < notes.length && notes[autoNext].tMs <= now) {
              press(notes[autoNext].lane, notes[autoNext].tMs)
              autoNext++
            }
          }
          let missed = 0
          for (const note of judge.advance(now)) {
            stage.miss(note, now)
            missed++
          }
          if (missed) {
            // One sound for any number of notes missed at once; with a boss standing, its
            // attack follows.
            sfx.grade(3)
            if (fight && !fight.defeated) bossAttack(now, lastCombo)
            lastCombo = judge.combo
            judgedChanged()
            if (!auto && opening.miss(missed)) {
              setHint(true)
              hintTimer = window.setTimeout(() => setHint(false), HINT_MS)
            }
          }
          if (fight) {
            const next = rageState(now, level.beatmap.rage)
            if (next !== rage) {
              rage = next
              if (root.current) root.current.dataset.rage = next
              if (next === 'warning') sfx.play('boss-rage')
              if (next === 'rage' && motion()) stage.shake(now, 7)
            }
            bossPulse(now)
          }
          const digit = countdownDigit(now)
          if (digit !== lastDigit) {
            if (digit !== null && lastDigit !== 0) sfx.countdown(digit)
            lastDigit = digit
          }
          if (wide && analyser && bins && motion()) {
            analyser.getByteFrequencyData(bins)
            stage.setSpectrum(bins)
          }
          const score = judge.score
          const combo = judge.combo
          stage.render(now, score, combo)
          if (wide) {
            if (score !== shown.score && panel.score) panel.score.textContent = String((shown.score = score)).padStart(7, '0')
            if (combo !== shown.combo && panel.combo) {
              panel.combo.textContent = String((shown.combo = combo))
              // Restart the pop on every new combo value; every tenth jumps higher.
              if (motion() && combo > 0) panel.combo.animate([{ transform: `scale(${panelJump ? 1.5 : 1.18})` }, { transform: 'scale(1)' }], { duration: panelJump ? 260 : 110, easing: 'ease-out' })
            }
            panelJump = false
          }
          if (progress.current) progress.current.style.transform = `scaleX(${songProgress(now, level.beatmap.durationMs).toFixed(4)})`
          frameCost?.push(performance.now() - perfNow)

          if (now > level.beatmap.durationMs + TAIL_MS) {
            finished = true
            judge.finish()
            const summary = JSON.parse(judge.summary()) as Summary
            callbacks.current.onDone({ summary, hits, inputLog, auto, debug: settings.debug, boss: fight?.outcome(level.hash, bossTitle, bossCast.current) })
          }
        })

        // Development builds only: lets the end-to-end test press keys in time with the song.
        const hooks = window as unknown as {
          __beatmintSongNow?: () => number
          __beatmintInput?: () => unknown
          __beatmintNotes?: () => unknown
          __beatmintFrameCost?: (start: boolean) => number[] | null
          __beatmintBoss?: () => unknown
          __beatmintPress?: (lane: number, tMs: number) => void
          __beatmintJuice?: () => unknown
        }
        if (import.meta.env.DEV) {
          hooks.__beatmintSongNow = () => songNow(performance.now())
          hooks.__beatmintInput = () => ({ delays, log: inputLog })
          hooks.__beatmintNotes = () => notes
          // A press at a chosen song time: a test's stand-in player keeps its timing even
          // when a headless browser draws at ten frames a second.
          hooks.__beatmintPress = (lane, tMs) => press(lane, Math.round(tMs))
          hooks.__beatmintBoss = () => (fight ? { hp: fight.hp, maxHp: fight.maxHp, damage: fight.damage, defeated: fight.defeated, rage, section: level.beatmap.rage ?? null } : null)
          // What the effects did: sound latencies, particles on screen, the score so far.
          hooks.__beatmintJuice = () => ({
            sfxLatency,
            sfxOn: sfx.isEnabled,
            motion: motion(),
            effects: fullEffects.current ? 'full' : 'lite',
            live: stage.liveEffects(songNow(performance.now())),
            flair: stage.flair(),
            score: judge.score,
            combo: judge.combo,
            summary: JSON.parse(judge.summary()) as Summary,
            log: inputLog,
          })
          // true starts collecting; false returns what was collected and stops.
          hooks.__beatmintFrameCost = (start) => {
            const collected = frameCost
            frameCost = start ? [] : null
            return collected
          }
        }

        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', onBlur)
        document.addEventListener('visibilitychange', onVisibility)
        context.addEventListener('statechange', onAudioState)
        element.addEventListener('pointerdown', onPointerDown)
        clock.start(buffer, LEAD_IN_MS, analyser ?? undefined)

        cleanup = () => {
          window.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('blur', onBlur)
          document.removeEventListener('visibilitychange', onVisibility)
          context.removeEventListener('statechange', onAudioState)
          element.removeEventListener('pointerdown', onPointerDown)
          clock.stop()
          stopBossTalk()
          delete hooks.__beatmintSongNow
          delete hooks.__beatmintInput
          delete hooks.__beatmintNotes
          delete hooks.__beatmintFrameCost
          delete hooks.__beatmintBoss
          delete hooks.__beatmintPress
          delete hooks.__beatmintJuice
          clearTimeout(exploding)
          hurt?.cancel()
          blink?.cancel()
          root.current?.classList.remove('boss-exploding', 'boss-gone')
          window.clearTimeout(hintTimer)
          analyser?.disconnect()
          for (const type of blocked) element.removeEventListener(type, block)
          document.documentElement.classList.remove('playing')
          // Never leave the shared context suspended for the next screen.
          if (guard.paused) void context.resume()
          if (stageRef.current === stage) stageRef.current = null
          stage.destroy()
          sfx.dispose()
          if (sfxRef.current === sfx) sfxRef.current = null
          if (hapticsRef.current === haptics) hapticsRef.current = null
          judge.free()
        }
        if (disposed) cleanup()
      })
      .catch((reason: unknown) => setError(String(reason)))

    return () => {
      disposed = true
      cleanup()
    }
  }, [buffer, level, settings.travelMs, offsetMs, settings.debug, settings.preciseClock, settings.voice, auto, fighting, bossTitle, form])

  const stats = timingStats(allDeltas)

  const beatmap = level.beatmap
  const seconds = Math.round(beatmap.durationMs / 1000)

  return (
    <div className="play" ref={root}>
      <div className="play-bar">
        <span className="play-title">{title}</span>
        <span className="play-meta">
          {beatmap.difficulty.toUpperCase()}
          {auto ? ' · AUTO' : ''}
          <span className="keys-only"> · ESC ออก</span>
        </span>
        <button
          type="button"
          className="play-sfx"
          aria-pressed={settings.sfx}
          aria-label={settings.sfx ? 'ปิดเสียงประกอบ' : 'เปิดเสียงประกอบ'}
          title={settings.sfx ? 'ปิดเสียงประกอบ' : 'เปิดเสียงประกอบ'}
          data-testid="sfx-toggle"
          // Never keep focus: Space or Enter must not toggle it again in the middle of a song.
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            onSfx?.(!settings.sfx)
            event.currentTarget.blur()
          }}
        >
          {settings.sfx ? '🔊' : '🔇'}
        </button>
        <button
          type="button"
          className="play-fx"
          aria-pressed={effects === 'full'}
          title={effects === 'full' ? 'ลูกเล่นเต็ม: กดเพื่อลดเหลือน้อย' : 'ลูกเล่นน้อย: กดเพื่อเปิดเต็ม'}
          data-testid="fx-toggle"
          // Never keep focus, as with the sound button.
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            onEffects?.(effects === 'full' ? 'lite' : 'full')
            event.currentTarget.blur()
          }}
        >
          <span>ลูกเล่น: {effects === 'full' ? 'เต็ม' : 'น้อย'}</span>
        </button>
        <button type="button" className="play-quit" aria-label="ออกจากเกม" onClick={onQuit}>
          ✕
        </button>
      </div>
      <div className="play-progress" role="progressbar" aria-label="ความคืบหน้าของเพลง">
        <i ref={progress} />
      </div>
      <div className="play-stage" ref={host} />
      {boss && (
        <>
          <div className="boss" data-testid="boss" ref={(node) => void (bossUi.current.box = node)}>
            <span className={`boss-figure boss-figure-form-${form}`} ref={(node) => void (bossUi.current.sprite = node)}>
              <BossSprite seed={level.hash} form={form} />
              <i className="boss-hurt" aria-hidden="true" ref={(node) => void (bossUi.current.hurt = node)} />
            </span>
            <div className="boss-info">
              <p className="boss-name">
                <span data-testid="boss-name">{bossTitle}</span>
                {boss.raid && <b className="boss-raid-tag">RAID</b>}
                {boss.rush && boss.rush.tiers > 1 && (
                  <b className="boss-tier-tag" data-testid="boss-tier">
                    BOSS {boss.rush.tier}/{boss.rush.tiers}
                  </b>
                )}
                <b className="boss-rage-tag">RAGE!</b>
                <b className="boss-down-tag">K.O.</b>
              </p>
              <div className="boss-hp" role="progressbar" aria-label="พลังชีวิตของบอส">
                <i ref={(node) => void (bossUi.current.bar = node)} />
              </div>
              <p className="boss-hp-text">
                HP <span data-testid="boss-hp" ref={(node) => void (bossUi.current.hp = node)} />
              </p>
            </div>
            <p className="boss-say" data-testid="boss-say" hidden ref={(node) => void (bossUi.current.say = node)} />
          </div>
          <div className="boss-flash" aria-hidden="true" ref={(node) => void (bossUi.current.flash = node)} />
          <p className="boss-lost" aria-hidden="true" ref={(node) => void (bossUi.current.lost = node)} />
          <p className="boss-warning" role="status" data-testid="boss-warning" ref={(node) => void (bossUi.current.warning = node)}>
            ⚠ บอสกำลังคลั่ง! โน้ตจะถี่ขึ้น
          </p>
        </>
      )}
      {/* Both panels exist only on wide screens (the stage decides; see .play-wide). */}
      <aside className="play-side play-side-left" aria-label="ข้อมูลด่าน">
        <p className="side-label">NOW PLAYING</p>
        <h2 className="side-title">{title}</h2>
        {info?.prompt && (
          <>
            <p className="side-label">PROMPT</p>
            <p className="side-prompt">“{info.prompt}”</p>
          </>
        )}
        <p className="side-label">CREATOR</p>
        <p className="side-creator">
          {info?.creator ? <span className="mono">{shortAddress(info.creator)}</span> : <span>ยังไม่ได้ mint</span>}
          {info?.levelId !== undefined && <span className="nft-tag">NFT #{info.levelId}</span>}
        </p>
        <dl className="side-facts">
          <div>
            <dt>LEVEL</dt>
            <dd>{beatmap.difficulty.toUpperCase()}</dd>
          </div>
          <div>
            <dt>BPM</dt>
            <dd>{beatmap.bpmX100 ? Math.round(beatmap.bpmX100 / 100) : '—'}</dd>
          </div>
          <div>
            <dt>NOTES</dt>
            <dd>{beatmap.notes.length}</dd>
          </div>
          <div>
            <dt>LENGTH</dt>
            <dd>
              {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            </dd>
          </div>
        </dl>
      </aside>
      <aside className="play-side play-side-right" aria-label="คะแนน">
        <p className="side-label">COMBO</p>
        <p className="side-combo" ref={(node) => void (hud.current.combo = node)}>
          0
        </p>
        <p className="side-label">SCORE</p>
        <p className="side-score" ref={(node) => void (hud.current.score = node)}>
          0000000
        </p>
        <p className="side-label">ACCURACY</p>
        <p className="side-accuracy" ref={(node) => void (hud.current.accuracy = node)}>
          --.-%
        </p>
        <dl className="side-grades">
          {(['perfect', 'great', 'good', 'miss'] as const).map((grade, index) => (
            <div key={grade} className={`grade-${index}`}>
              <dt>{GRADE_LABELS[index]}</dt>
              <dd ref={(node) => void (hud.current[grade] = node)}>0</dd>
            </div>
          ))}
        </dl>
      </aside>
      {hint && !paused && (
        <p className="play-hint" role="status">
          กดตอนโน้ตแตะเส้น
        </p>
      )}
      {paused && (
        <div className="paused" role="status">
          <strong>PAUSED</strong>
          <span>แตะจอหรือกดปุ่มใดก็ได้เพื่อเล่นต่อ</span>
        </div>
      )}
      {error && <p className="play-error">เปิดตัวเกมไม่สำเร็จ: {error}</p>}
      {settings.debug && (
        <aside className="debug" aria-label="timing debug">
          <h3>TIMING DEBUG</h3>
          <dl>
            <dt>renderer</dt>
            <dd>{renderer || '…'}</dd>
            <dt>offset</dt>
            <dd>
              {offsetMs} ms{settings.calibrated ? '' : ' (auto)'}
            </dd>
            <dt>clock</dt>
            <dd>{settings.preciseClock ? 'precise (flag on)' : 'currentTime'}</dd>
            <dt>clock step</dt>
            <dd className={clockStep.medianMs > 12 ? 'debug-bad' : ''}>
              {clockStep.windows === 0
                ? 'measuring…'
                : `${clockStep.minMs.toFixed(1)} / ${clockStep.medianMs.toFixed(1)} / ${clockStep.maxMs.toFixed(1)} ms`}
            </dd>
            <dt />
            <dd className="debug-note">min / median / max</dd>
            <dt>frame</dt>
            <dd className={frameTime.count && frameTime.medianMs > 18 ? 'debug-bad' : ''}>
              {frameTime.count ? `${(1000 / frameTime.medianMs).toFixed(0)} fps · ${frameTime.medianMs.toFixed(1)} ms (max ${frameTime.maxMs.toFixed(0)})` : 'measuring…'}
            </dd>
            <dt>input delay</dt>
            <dd>
              key {inputDelay.key.count ? `${inputDelay.key.medianMs.toFixed(1)} (max ${inputDelay.key.maxMs.toFixed(0)})` : '—'} · touch{' '}
              {inputDelay.touch.count ? `${inputDelay.touch.medianMs.toFixed(1)} (max ${inputDelay.touch.maxMs.toFixed(0)})` : '—'} ms
            </dd>
            <dt>stray taps</dt>
            <dd>{strays}</dd>
            <dt>hits</dt>
            <dd>{stats.count}</dd>
            <dt>mean</dt>
            <dd>{formatMs(stats.meanMs)}</dd>
            <dt>spread</dt>
            <dd>±{stats.spreadMs.toFixed(1)} ms</dd>
            <dt>early / late</dt>
            <dd>
              {stats.early} / {stats.late}
            </dd>
          </dl>
          <ol>
            {recent.map((hit, index) => (
              <li key={`${stats.count - index}`} className={`grade-${hit.grade}`}>
                <span className="debug-key">{LANE_KEYS[hit.lane]}</span>
                <span className="debug-ms">{formatMs(hit.deltaMs)}</span>
                <span className="debug-grade">{GRADE_LABELS[hit.grade]}</span>
                <span className="debug-meter">
                  <i style={{ left: `${50 + (hit.deltaMs / 135) * 50}%` }} />
                </span>
              </li>
            ))}
          </ol>
          <p className="debug-hint">ลบ = กดเร็วไป · บวก = กดช้าไป</p>
        </aside>
      )}
    </div>
  )
}
