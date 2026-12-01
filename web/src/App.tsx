import { Suspense, lazy, useEffect, useState } from 'react'
import { audioContext, decodeFile, renderDemoTrack, reportedLatency, resumeAudio, toMono } from './audio'
import { type Difficulty, type Level, buildLevel, engineVersion, loadEngine } from './engine'
import { Calibrate } from './screens/Calibrate'
import { Home, type Track } from './screens/Home'
import type { PlayResult } from './screens/Play'
import { type FallbackLevel, fetchFallbackAudio, loadFallbackLevels } from './fallback'
import { Result } from './screens/Result'
import { resolveOffsetMs, useSettings } from './settings'

// The game screen pulls in PixiJS; loading it separately lets the first screen appear sooner.
const loadPlay = () => import('./screens/Play')
const Play = lazy(() => loadPlay().then((module) => ({ default: module.Play })))

type Screen = 'home' | 'play' | 'result' | 'calibrate'

interface Analysed extends Track {
  mono: Float32Array
}

function App() {
  const [settings, updateSettings] = useSettings()
  const [screen, setScreen] = useState<Screen>('home')
  const [track, setTrack] = useState<Analysed | null>(null)
  const [difficulty, setDifficulty] = useState<Difficulty>('normal')
  const [level, setLevel] = useState<Level | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [auto, setAuto] = useState(false)
  const [result, setResult] = useState<PlayResult | null>(null)
  const [playId, setPlayId] = useState(0)
  const [version, setVersion] = useState('')
  const [latency, setLatency] = useState(0)
  const offsetMs = resolveOffsetMs(settings, latency)
  const [fallbacks, setFallbacks] = useState<FallbackLevel[]>([])

  useEffect(() => {
    loadEngine()
      .then(() => setVersion(engineVersion()))
      .catch((reason: unknown) => setError(`โหลด engine ไม่สำเร็จ: ${String(reason)}`))
    void loadFallbackLevels().then(setFallbacks)
    // Fetch the game screen in the background so START is instant.
    void loadPlay()
  }, [])

  const analyse = async (title: string, load: () => Promise<AudioBuffer>, forDifficulty: Difficulty) => {
    setError('')
    setLevel(null)
    setBusy('กำลังถอดรหัสเพลง…')
    try {
      await loadEngine()
      const buffer = await load()
      setBusy('กำลังสร้างโน้ต…')
      // Let the status paint before the synchronous analysis runs.
      await new Promise(requestAnimationFrame)
      const mono = toMono(buffer)
      setTrack({ title, buffer, mono })
      setLevel(buildLevel(mono, buffer.sampleRate, forDifficulty))
    } catch (reason) {
      setTrack(null)
      setError(`ใช้เพลงนี้ไม่ได้ (${reason instanceof Error ? reason.message : String(reason)})`)
    } finally {
      setBusy('')
    }
  }

  const changeDifficulty = (next: Difficulty) => {
    setDifficulty(next)
    if (!track) return
    try {
      setError('')
      setLevel(buildLevel(track.mono, track.buffer.sampleRate, next))
    } catch (reason) {
      setLevel(null)
      setError(`สร้างโน้ตระดับนี้ไม่ได้ (${reason instanceof Error ? reason.message : String(reason)})`)
    }
  }

  const start = async (autoPlay: boolean) => {
    await resumeAudio()
    // The latency is only known once the context is running.
    setLatency(reportedLatency())
    setAuto(autoPlay)
    setPlayId((id) => id + 1)
    setScreen('play')
  }

  if (screen === 'play' && track && level) {
    return (
      <Suspense fallback={<p className="busy loading-game">กำลังโหลดตัวเกม…</p>}>
        <Play
          key={playId}
        title={track.title}
        buffer={track.buffer}
        level={level}
        settings={settings}
        offsetMs={offsetMs}
        auto={auto}
        onDone={(outcome) => {
          setResult(outcome)
          setScreen('result')
        }}
        onQuit={() => setScreen('home')}
        />
      </Suspense>
    )
  }

  return (
    <div className="shell">
      <header className="marquee">
        <h1>
          BEAT<span>MINT</span>
        </h1>
        <p>พิมพ์ · แต่งเพลง · เล่น · mint</p>
      </header>

      <main>
        {screen === 'calibrate' && (
          <Calibrate
            settings={settings}
            onSave={(offsetMs) => {
              updateSettings({ offsetMs, calibrated: true })
              setScreen('home')
            }}
            onBack={() => setScreen('home')}
          />
        )}
        {screen === 'result' && track && result && (
          <Result
            title={track.title}
            result={result}
            offsetMs={offsetMs}
            onApplyOffset={(next) => updateSettings({ offsetMs: next, calibrated: true })}
            onRetry={() => start(auto)}
            onHome={() => setScreen('home')}
          />
        )}
        {screen === 'home' && (
          <Home
            track={track}
            level={level}
            difficulty={difficulty}
            busy={busy}
            error={error}
            settings={settings}
            offsetMs={offsetMs}
            onFile={(file) => analyse(file.name.replace(/\.[^.]+$/, ''), () => decodeFile(file), difficulty)}
            onDemo={() => analyse('Demo Loop 124', renderDemoTrack, difficulty)}
            fallbacks={fallbacks}
            onFallback={(entry) =>
              analyse(entry.title, async () => audioContext().decodeAudioData(await fetchFallbackAudio(entry)), difficulty)
            }
            onDifficulty={changeDifficulty}
            onStart={start}
            onCalibrate={() => setScreen('calibrate')}
            onSettings={updateSettings}
          />
        )}
      </main>

      <footer className="foot">engine {version || '…'} · KUB Testnet 25925</footer>
    </div>
  )
}

export default App
