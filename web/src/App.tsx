import { useEffect, useState } from 'react'
import init, { engineVersion } from './engine-wasm/beatmint_engine'

// Phase 1 smoke screen: proves the WASM engine and the server are both reachable.
function App() {
  const [engine, setEngine] = useState('loading…')
  const [server, setServer] = useState('checking…')

  useEffect(() => {
    init()
      .then(() => setEngine(engineVersion()))
      .catch((e: unknown) => setEngine(`failed: ${String(e)}`))
    fetch('/api/health')
      .then(async (r) => setServer(r.ok ? await r.text() : `HTTP ${r.status}`))
      .catch(() => setServer('offline'))
  }, [])

  return (
    <main>
      <h1>BeatMint</h1>
      <p>engine (wasm): {engine}</p>
      <p>server: {server}</p>
    </main>
  )
}

export default App
