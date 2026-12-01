let ctx: AudioContext | undefined

export function audioContext(): AudioContext {
  ctx ??= new AudioContext({ latencyHint: 'interactive' })
  return ctx
}

/** Browsers keep the context suspended until a user gesture; call this from a click handler. */
export async function resumeAudio(): Promise<AudioContext> {
  const context = audioContext()
  if (context.state !== 'running') await context.resume()
  return context
}

export async function decodeFile(file: File): Promise<AudioBuffer> {
  return audioContext().decodeAudioData(await file.arrayBuffer())
}

/** Output latency the browser reports, in seconds (0 when it reports none). */
export function reportedLatency(): number {
  const context = audioContext()
  return context.outputLatency || context.baseLatency || 0
}

/** Averages channels into one, which is what the engine analyses. */
export function mixToMono(channels: Float32Array[]): Float32Array {
  const length = channels[0]?.length ?? 0
  const mono = new Float32Array(length)
  for (const data of channels) {
    for (let i = 0; i < length; i++) mono[i] += data[i] / channels.length
  }
  return mono
}

export function toMono(buffer: AudioBuffer): Float32Array {
  return mixToMono(Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel)))
}

/** A short synthesised drum-and-bass loop, so the game can be tried without a file. */
export async function renderDemoTrack(): Promise<AudioBuffer> {
  const sampleRate = 44100
  const bpm = 124
  const beat = 60 / bpm
  const bars = 16
  const offline = new OfflineAudioContext(1, Math.ceil((bars * 4 * beat + 2) * sampleRate), sampleRate)

  const noise = offline.createBuffer(1, sampleRate, sampleRate)
  const samples = noise.getChannelData(0)
  let seed = 1234567
  for (let i = 0; i < samples.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    samples[i] = seed / 2147483648 - 1
  }

  const envelope = (at: number, peak: number, decay: number) => {
    const gain = offline.createGain()
    gain.gain.setValueAtTime(peak, at)
    gain.gain.exponentialRampToValueAtTime(0.001, at + decay)
    gain.connect(offline.destination)
    return gain
  }
  const kick = (at: number) => {
    const osc = offline.createOscillator()
    osc.frequency.setValueAtTime(150, at)
    osc.frequency.exponentialRampToValueAtTime(45, at + 0.12)
    osc.connect(envelope(at, 0.9, 0.22))
    osc.start(at)
    osc.stop(at + 0.25)
  }
  const burst = (at: number, cutoff: number, peak: number, decay: number) => {
    const source = offline.createBufferSource()
    source.buffer = noise
    const filter = offline.createBiquadFilter()
    filter.type = 'highpass'
    filter.frequency.value = cutoff
    source.connect(filter).connect(envelope(at, peak, decay))
    source.start(at)
    source.stop(at + decay + 0.02)
  }
  const tone = (at: number, hz: number, type: OscillatorType, peak: number, decay: number) => {
    const osc = offline.createOscillator()
    osc.type = type
    osc.frequency.value = hz
    osc.connect(envelope(at, peak, decay))
    osc.start(at)
    osc.stop(at + decay + 0.02)
  }

  const bassLine = [55, 55, 65.4, 49]
  const lead = [440, 523.3, 659.3, 587.3, 523.3, 440, 392, 523.3]
  for (let bar = 0; bar < bars; bar++) {
    for (let step = 0; step < 16; step++) {
      const at = 0.5 + (bar * 16 + step) * (beat / 4)
      if (step % 4 === 0) kick(at)
      if (step % 8 === 4) burst(at, 1500, 0.5, 0.16)
      if (step % 2 === 0 || bar % 4 === 3) burst(at, 7000, 0.18, 0.04)
      if (step % 4 === 2) tone(at, bassLine[bar % 4], 'sawtooth', 0.25, 0.2)
      if (bar >= 4 && step % 2 === 0 && (bar + step) % 3 !== 0) {
        tone(at, lead[(bar * 3 + step / 2) % lead.length], 'square', 0.1, 0.14)
      }
    }
  }
  return offline.startRendering()
}
