import { type BossCast, castBoss } from './boss'
import { joinRaid } from './raid'
import { type ReactNode, Suspense, lazy, useEffect, useState } from 'react'
import { audioContext, encodeWav, renderDemoTrack, reportedLatency, resumeAudio, toMono } from './audio'
import { type ChainInfo, fetchAudio, fetchBeatmap, fetchMetadata, loadChainInfo } from './chain/api'
import type { ChainRun } from './chain/ui'
import { type Difficulty, type Level, buildLevel, engineVersion, loadEngine } from './engine'
import { type FallbackLevel, fetchFallbackAudio, loadFallbackLevels } from './fallback'
import { type Features, NO_FEATURES, loadFeatures } from './features'
import { joinUrl } from './host'
import { loadLevelAudio } from './levelAudio'
import { navigate, useRoute } from './route'
import { Calibrate } from './screens/Calibrate'
import type { ForgeState } from './screens/Forge'
import { Home, type Track } from './screens/Home'
import type { LevelInfo, PlayResult } from './screens/Play'
import { Result } from './screens/Result'
import { resolveOffsetMs, shouldOfferCalibration, useSettings } from './settings'
import { type AiMode, type Commentary, SongRefused, fetchCommentary, generateSong, loadAiMode, songErrorText, statusText } from './songs'

// The game screen pulls in PixiJS; loading it separately lets the first screen appear sooner.
const loadPlay = () => import('./screens/Play')
const Play = lazy(() => loadPlay().then((module) => ({ default: module.Play })))

// Wallet and contract code is only fetched when the server reports a deployment. The
// module is kept in state rather than behind React.lazy: a suspended render above the
// wallet provider would rebuild it and drop the connection.
type ChainUi = typeof import('./chain/ui')

type Screen = 'home' | 'play' | 'result' | 'calibrate'

interface Analysed extends Track {
  mono: Float32Array
  /** The tempo the song was asked for, if it was made from a prompt. */
  askedBpm?: number
  /** The audio as it would be stored for other players: original file bytes, or a WAV of the samples. */
  source: { bytes: ArrayBuffer; type: string }
}

/** Everything the game screen needs for one run. */
interface StageSet {
  title: string
  buffer: AudioBuffer
  level: Level
  info?: LevelInfo
  /** The level's boss; a level without one gets the house boss when boss mode is on. */
  boss?: BossCast
}

interface Loaded {
  buffer: AudioBuffer
  source?: { bytes: ArrayBuffer; type: string }
}

async function decodeBytes(bytes: ArrayBuffer, type: string): Promise<Loaded> {
  // decodeAudioData takes ownership of the buffer it is given, so it gets a copy.
  return { buffer: await audioContext().decodeAudioData(bytes.slice(0)), source: { bytes, type } }
}

function App() {
  const [settings, updateSettings] = useSettings()
  const route = useRoute()
  const [screen, setScreen] = useState<Screen>('home')
  const [track, setTrack] = useState<Analysed | null>(null)
  const [difficulty, setDifficulty] = useState<Difficulty>('normal')
  const [level, setLevel] = useState<Level | null>(null)
  const [busy, setBusy] = useState('')
  const [forge, setForge] = useState<ForgeState | null>(null)
  const [error, setError] = useState('')
  const [auto, setAuto] = useState(false)
  const [result, setResult] = useState<PlayResult | null>(null)
  const [playId, setPlayId] = useState(0)
  const [version, setVersion] = useState('')
  const [latency, setLatency] = useState(0)
  const offsetMs = resolveOffsetMs(settings, latency)
  const [fallbacks, setFallbacks] = useState<FallbackLevel[]>([])
  const [chainInfo, setChainInfo] = useState<ChainInfo | null>(null)
  const [chainUi, setChainUi] = useState<ChainUi | null>(null)
  /** Chain features are on only once both the deployment and the code for it are known. */
  const chain = chainInfo && chainUi ? { info: chainInfo, ui: chainUi } : null
  /** Set while a paid play is in the game or waiting to be submitted. */
  const [chainRun, setChainRun] = useState<ChainRun | null>(null)
  const [aiMode, setAiMode] = useState<AiMode>(null)
  const [features, setFeatures] = useState<Features>(NO_FEATURES)
  const [promptDraft, setPromptDraft] = useState('')
  const [commentary, setCommentary] = useState<{ line: Commentary; askedAt: number } | null>(null)
  /** What is being played; for a paid play this is the on-chain level, not the Home screen's track. */
  const [stage, setStage] = useState<StageSet | null>(null)
  /** The prompt the loaded track was made from; empty for files and the demo. */
  const [trackPrompt, setTrackPrompt] = useState('')
  const [trackBoss, setTrackBoss] = useState<BossCast | null>(null)
  /** A run waiting behind the one-time calibration offer. */
  const [offer, setOffer] = useState<{ next: StageSet; calibrating: boolean } | null>(null)

  useEffect(() => {
    loadEngine()
      .then(() => setVersion(engineVersion()))
      .catch((reason: unknown) => setError(`โหลด engine ไม่สำเร็จ: ${String(reason)}`))
    void loadFallbackLevels().then(setFallbacks)
    void loadAiMode().then(setAiMode)
    void loadFeatures().then(setFeatures)
    void loadChainInfo().then(async (info) => {
      if (!info) return
      setChainUi(await import('./chain/ui'))
      setChainInfo(info)
    })
    // Fetch the game screen in the background so START is instant.
    void loadPlay()
  }, [])

  /** Returns the level that came out of it, or null. `fromPrompt` keeps the prompt flow's progress on screen. */
  const analyse = async (title: string, load: () => Promise<Loaded>, forDifficulty: Difficulty, fromPrompt = false, askedBpm?: number): Promise<StageSet | null> => {
    if (!fromPrompt) {
      setForge(null)
      setTrackPrompt('')
      setTrackBoss(null)
    }
    setError('')
    setLevel(null)
    setBusy('กำลังถอดรหัสเพลง…')
    try {
      await loadEngine()
      const { buffer, source } = await load()
      setBusy('กำลังสร้างโน้ต…')
      // Let the status paint before the synchronous analysis runs.
      await new Promise(requestAnimationFrame)
      const mono = toMono(buffer)
      // The file that will be uploaded with the level: the beatmap is tied to it.
      const audio = source ?? { bytes: encodeWav(mono, buffer.sampleRate), type: 'audio/wav' }
      setTrack({ title, buffer, mono, askedBpm, source: audio })
      const built = buildLevel(audio.bytes, mono, buffer.sampleRate, forDifficulty, features.bossMode, askedBpm)
      setLevel(built)
      return { title, buffer, level: built }
    } catch (reason) {
      setTrack(null)
      setError(`ใช้เพลงนี้ไม่ได้ (${reason instanceof Error ? reason.message : String(reason)})`)
      return null
    } finally {
      setBusy('')
    }
  }

  const compose = async (prompt: string) => {
    setError('')
    setLevel(null)
    setBusy('กำลังส่งคำขอ…')
    // Each stage below is entered when the server (or this browser) really starts it.
    setForge({ stage: 'planning', since: performance.now() })
    let song
    try {
      // The guest wallet, when the wallet code is loaded and this browser has one.
      const guest = chainUi ? (await import('./chain/guest')).guestAddress() : null
      song = await generateSong(
        prompt,
        (status) => {
          setBusy(statusText(status))
          setForge({ ...status, since: performance.now() })
        },
        undefined,
        undefined,
        guest,
      )
    } catch (reason) {
      setBusy('')
      setForge(null)
      // A refusal has a reason the player can act on (wait, type more): that is shown in
      // Thai. Anything else keeps its detail, for whoever is running the server.
      setError(reason instanceof SongRefused && reason.code ? songErrorText(reason) : `แต่งเพลงไม่สำเร็จ (${reason instanceof Error ? reason.message : String(reason)}) ลองใหม่ หรือใช้ไฟล์เพลง/ด่านสำรอง`)
      // The server has just said that players do not make levels today: hide the box too.
      if (reason instanceof SongRefused && reason.code === 'public_create_off') setFeatures((now) => ({ ...now, publicCreate: false }))
      return
    }
    const { plan, audioUrl } = song
    setTrackPrompt(prompt.trim())
    setTrackBoss(song.boss ? castBoss(song.boss, `/api/songs/${plan.id}`) : null)
    setForge({ stage: 'analysing', title: plan.title, bpm: plan.bpm, musicPrompt: plan.musicPrompt, fallback: plan.fallback, since: performance.now() })
    setDifficulty(plan.difficulty)
    const made = await analyse(
      plan.title,
      async () => {
        const response = await fetch(audioUrl)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return decodeBytes(await response.arrayBuffer(), response.headers.get('content-type') ?? 'audio/wav')
      },
      plan.difficulty,
      true,
      plan.bpm,
    )
    setForge(made ? { stage: 'ready', title: plan.title, since: performance.now() } : null)
  }

  const changeDifficulty = (next: Difficulty) => {
    setDifficulty(next)
    if (!track) return
    try {
      setError('')
      setLevel(buildLevel(track.source.bytes, track.mono, track.buffer.sampleRate, next, features.bossMode, track.askedBpm))
    } catch (reason) {
      setLevel(null)
      setError(`สร้างโน้ตระดับนี้ไม่ได้ (${reason instanceof Error ? reason.message : String(reason)})`)
    }
  }

  const launch = async (next: StageSet, autoPlay: boolean) => {
    await resumeAudio()
    // The latency is only known once the context is running.
    setLatency(reportedLatency())
    setStage(next)
    setAuto(autoPlay)
    setPlayId((id) => id + 1)
    setScreen('play')
  }

  /**
   * Starts a run. From the home screen (`mayOffer`) a player who has never calibrated is
   * offered it once first and can skip. A paid play from a level page never stops to ask:
   * in a room playing together everyone starts at once, on the automatic offset.
   */
  const begin = async (next: StageSet, autoPlay: boolean, mayOffer: boolean) => {
    if (mayOffer && shouldOfferCalibration(settings, autoPlay)) {
      setOffer({ next, calibrating: false })
      return
    }
    await launch(next, autoPlay)
  }

  /** Answers the calibration offer. Either way it is not made again. */
  const answerOffer = async (calibrate: boolean) => {
    if (!offer) return
    updateSettings({ calibrateAsked: true })
    if (calibrate) {
      await resumeAudio()
      setOffer({ ...offer, calibrating: true })
      setScreen('calibrate')
    } else {
      setOffer(null)
      await launch(offer.next, false)
    }
  }

  /** Leaves the calibration screen: on to the run that was waiting, if there is one. */
  const afterCalibrate = async () => {
    const waiting = offer?.calibrating ? offer.next : null
    setOffer(null)
    if (waiting) await launch(waiting, false)
    else setScreen('home')
  }

  const start = async (autoPlay: boolean) => {
    if (!track || !level) return
    setChainRun(null)
    await begin({ title: track.title, buffer: track.buffer, level, info: { prompt: trackPrompt || undefined }, boss: trackBoss ?? undefined }, autoPlay, true)
  }

  /** "Play now": the loaded level if there is one, otherwise the built-in demo, with no stop in between. */
  const playNow = async () => {
    // Inside the click, before anything is awaited, so the browser lets the sound start.
    void resumeAudio()
    if (track && level && level.beatmap.notes.length > 0) return start(false)
    setChainRun(null)
    const made = await analyse('Demo Loop 124', async () => ({ buffer: await renderDemoTrack() }), difficulty)
    if (made) await begin(made, false, true)
  }

  /** A paid play: everyone gets the creator's beatmap and audio from the server. */
  const startChainRun = async (run: ChainRun) => {
    setError('')
    setBusy('กำลังโหลดด่าน…')
    try {
      // Resume inside the click that paid, before any awaited download.
      await resumeAudio()
      await loadEngine()
      const [beatmap, audio, metadata, party] = await Promise.all([
        fetchBeatmap(run.hash),
        loadLevelAudio(run.hash, {
          fetchAudio,
          decode: (bytes) => audioContext().decodeAudioData(bytes),
          canPlayType: (type) => document.createElement('audio').canPlayType(type),
          store: window.localStorage,
        }),
        // Only for the side panel; a level plays without it.
        fetchMetadata(run.hash).catch(() => null),
        // In boss mode a paid play is a raid: the player joins the level's shared fight.
        features.bossMode ? joinRaid(run.playId) : null,
      ])
      const buffer = audio.decoded
      document.documentElement.dataset.levelAudio = `${audio.format}:${audio.bytes}`
      setChainRun(run)
      await begin(
        {
          title: run.title,
          buffer,
          level: { beatmap, json: JSON.stringify(beatmap), hash: run.hash },
          info: { prompt: metadata?.prompt ?? undefined, creator: run.creator, levelId: run.levelId },
          // In a Boss Rush the round decides which of the boss's forms is fought.
          boss: features.bossMode
            ? {
                ...castBoss(metadata?.boss, `/api/levels/${run.hash}`, party?.form ?? 1),
                raid: party ? { maxHp: party.maxHp, damage: party.damage } : undefined,
                rush: party ? { form: party.form, tier: party.tier, tiers: party.tiers } : undefined,
              }
            : undefined,
        },
        false,
        false,
      )
    } catch (reason) {
      setError(`โหลดด่านไม่ได้ (${reason instanceof Error ? reason.message : String(reason)}) ค่าเล่นที่จ่ายแล้วยังใช้ได้ กลับมาที่หน้าด่านเพื่อเล่น`)
    } finally {
      setBusy('')
    }
  }

  const openLevel = (id: number) => {
    setScreen('home')
    navigate(`#/level/${id}`)
  }

  // The wallet provider wraps every screen, the game included: unmounting it would forget
  // which account paid for the play.
  const withChain = (content: ReactNode) => (chain ? <chain.ui.ChainProvider info={chain.info}>{content}</chain.ui.ChainProvider> : content)

  let body
  if (screen === 'play' && stage) {
    return withChain(
      <Suspense fallback={<p className="busy loading-game">กำลังโหลดตัวเกม…</p>}>
        <Play
          key={playId}
          title={stage.title}
          info={stage.info}
          buffer={stage.buffer}
          level={stage.level}
          settings={settings}
          offsetMs={offsetMs}
          auto={auto}
          boss={features.bossMode ? (stage.boss ?? castBoss(null, null)) : undefined}
          onSfx={(sfx) => updateSettings({ sfx })}
          onEffects={(effects) => updateSettings({ effects })}
          onDone={(outcome) => {
            // Development builds only: the whole result, for the end-to-end tests.
            if (import.meta.env.DEV) (window as unknown as { __beatmintResult?: PlayResult }).__beatmintResult = outcome
            setResult(outcome)
            setCommentary(null)
            // AUTO PLAY and debug runs are not real runs; they get no commentary.
            if (aiMode && stage && !outcome.auto && !outcome.debug) {
              const askedAt = performance.now()
              void fetchCommentary(stage.title, outcome.summary).then((line) => setCommentary(line && { line, askedAt }))
            }
            setScreen('result')
          }}
          onQuit={() => setScreen('home')}
        />
      </Suspense>,
    )
  } else if (screen === 'calibrate') {
    body = (
      <Calibrate
        settings={settings}
        onSave={(next) => {
          updateSettings({ offsetMs: next, calibrated: true })
          void afterCalibrate()
        }}
        onBack={() => void afterCalibrate()}
      />
    )
  } else if (screen === 'result' && stage && result) {
    body = (
      <Result
        title={stage.title}
        result={result}
        commentary={commentary}
        debug={settings.debug}
        voiceOn={settings.voice}
        onVoice={(voice) => updateSettings({ voice })}
        levelUrl={chain && chainRun ? joinUrl(window.location.origin, chain.info.publicBaseUrl, chainRun.levelId).url : undefined}
        offsetMs={offsetMs}
        onApplyOffset={(next) => updateSettings({ offsetMs: next, calibrated: true })}
        onRetry={() => {
          // A retry is a free run of the same level; the paid play has had its one result.
          setChainRun(null)
          if (stage) void launch(stage, auto)
        }}
        onHome={() => {
          setScreen('home')
          navigate('')
        }}
        chainSlot={chain && chainRun ? <chain.ui.SubmitPanel run={chainRun} result={result} onLevel={() => openLevel(chainRun.levelId)} /> : undefined}
      />
    )
  } else if (chain && route.name === 'level') {
    body = (
      <>
        {error && <p className="warn">{error}</p>}
        <chain.ui.LevelPage key={route.id} levelId={route.id} debug={settings.debug} loading={busy} onPlay={startChainRun} calibrated={settings.calibrated} onCalibrate={() => setScreen('calibrate')} />
      </>
    )
  } else if (chain && route.name === 'host') {
    body = <chain.ui.HostPage key={route.id} levelId={route.id} onPick={(id) => navigate(`#/host/${id}`)} />
  } else if (chain && route.name === 'levels') {
    body = <chain.ui.LevelList onOpen={openLevel} />
  } else if (chain && route.name === 'creator') {
    body = <chain.ui.CreatorPage onOpen={openLevel} />
  } else {
    body = (
      <Home
        track={track}
        level={level}
        difficulty={difficulty}
        busy={busy}
        forge={forge}
        samples={track?.mono}
        error={error}
        settings={settings}
        offsetMs={offsetMs}
        onPrompt={aiMode && features.publicCreate ? compose : undefined}
        createClosed={!!aiMode && !features.publicCreate}
        draft={promptDraft}
        onDraft={setPromptDraft}
        mockAi={aiMode === 'mock'}
        onFile={(file) => analyse(file.name.replace(/\.[^.]+$/, ''), async () => decodeBytes(await file.arrayBuffer(), file.type || 'audio/mpeg'), difficulty)}
        onDemo={() => analyse('Demo Loop 124', async () => ({ buffer: await renderDemoTrack() }), difficulty)}
        onPlayNow={playNow}
        onchain={!!chain}
        fallbacks={fallbacks}
        onFallback={(entry) => analyse(entry.title, async () => decodeBytes(await fetchFallbackAudio(entry), 'audio/mpeg'), difficulty, false, entry.askedBpm)}
        onDifficulty={changeDifficulty}
        onStart={start}
        onCalibrate={() => setScreen('calibrate')}
        onSettings={updateSettings}
        chainSlot={
          chain && track && level ? (
            <chain.ui.MintPanel key={level.hash} title={track.title} prompt={trackPrompt || undefined} debug={settings.debug} hash={level.hash} beatmap={level.beatmap} audio={track.source} onMinted={openLevel} />
          ) : undefined
        }
      />
    )
  }

  const page = (
    <div className={route.name === 'host' ? 'shell shell-wide' : 'shell'}>
      <header className="marquee">
        <h1>
          BEAT<span>MINT</span>
        </h1>
        <p>พิมพ์ · แต่งเพลง · เล่น · mint</p>
      </header>
      {offer && !offer.calibrating && (
        <div className="offer" role="dialog" aria-modal="true" aria-labelledby="offer-title">
          <div className="offer-card">
            <p className="hero-kicker">FIRST PLAY</p>
            <h2 id="offer-title">จูนเสียงกับจอก่อนไหม</h2>
            <p>
              ลำโพงและจอแต่ละเครื่องหน่วงไม่เท่ากัน เคาะตามจังหวะ 16 ครั้ง (ประมาณ 15 วินาที) แล้วเกมจะตัดสินตรงกับที่หูได้ยิน ข้ามได้
              และกลับมาทำทีหลังได้ที่ ตั้งค่า → CALIBRATE
            </p>
            <div className="row">
              <button type="button" className="btn btn-primary" onClick={() => void answerOffer(true)}>
                CALIBRATE ก่อน
              </button>
              <button type="button" className="btn" onClick={() => void answerOffer(false)}>
                ข้าม เล่นเลย
              </button>
            </div>
          </div>
        </div>
      )}
      {chain && (
        <chain.ui.WalletBar
          onNavigate={(hash) => {
            setScreen('home')
            navigate(hash)
          }}
        />
      )}
      <main>{body}</main>
      <footer className="foot">
        engine {version || '…'} · {chain ? `chain ${chain.info.chainId}` : 'ไม่ได้เชื่อม chain'}
      </footer>
    </div>
  )

  return withChain(page)
}

export default App
