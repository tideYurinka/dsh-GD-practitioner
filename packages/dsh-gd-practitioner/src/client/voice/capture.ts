/**
 * Browser microphone port: permission probing, one recording per capture, and the
 * 16 kHz mono PCM16 WAV encoding DSH's speech Remote accepts.
 *
 * Everything hardware-shaped lives behind {@link VoiceAudioPort}, so the drill
 * can be rendered with a stub that never touches a real microphone.
 */

/** Microphone permission as the browser reports it without prompting. */
export type MicrophoneState = 'granted' | 'prompt' | 'denied' | 'unsupported'

/** Capture failures that make voice unusable for the rest of the view. */
export type VoiceDegradeReason = 'permission' | 'unavailable'

/** Why one capture failed; the view localizes the consequence. */
export type CaptureFailure = 'permission' | 'unavailable' | 'interrupted' | 'empty' | 'cancelled'

/** One microphone recording. A disposed capture releases its tracks immediately. */
export interface VoiceCapture {
  /** Acquire the device and start recording; `onInterrupted` reports device loss. */
  start(onInterrupted?: (failure: CaptureFailure) => void): Promise<void>
  /** Current RMS level of the live signal, or zero outside recording. */
  amplitude(): number
  /** Stop recording and return the resampled canonical WAV bytes. */
  stop(maxDurationSeconds: number): Promise<Uint8Array>
  /** Release the microphone and audio graph. */
  dispose(): Promise<void>
}

/** The whole browser-audio boundary the drill consumes. */
export interface VoiceAudioPort {
  createCapture(): VoiceCapture
  probePermission(): Promise<MicrophoneState>
  /** Ask for microphone access; the acquired stream is released right away. */
  requestPermission(): Promise<boolean>
}

/** Encode mono floating-point samples as the canonical PCM16 WAV the Host accepts. */
export function encodeWave(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string): void => {
    for (let index = 0; index < value.length; index += 1) bytes[at + index] = value.charCodeAt(index)
  }
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true); view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (const [index, sample] of samples.entries()) {
    const value = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + index * 2, Math.round(value * (value < 0 ? 32_768 : 32_767)), true)
  }
  return bytes
}

/** Encode one recording for the JSON Remote carrier, without a data URL prefix. */
export function audioBase64(bytes: Uint8Array): string {
  let text = ''
  for (let index = 0; index < bytes.length; index += 8192) {
    text += String.fromCharCode(...bytes.subarray(index, index + 8192))
  }
  return btoa(text)
}

/** Microphone acquisition that keeps the live level analyser available to the waveform. */
class BrowserCapture implements VoiceCapture {
  private stream: MediaStream | undefined
  private recorder: MediaRecorder | undefined
  private context: AudioContext | undefined
  private analyser: AnalyserNode | undefined
  private chunks: Blob[] = []
  private readonly samples = new Float32Array(128)
  private readonly lifetime = new AbortController()
  private release: Promise<void> | undefined

  async start(onInterrupted?: (failure: CaptureFailure) => void): Promise<void> {
    const devices = navigator.mediaDevices
    if (devices === undefined || typeof MediaRecorder === 'undefined') throw new Error('unavailable')
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotAllowedError') throw new Error('permission')
      if (error instanceof DOMException && error.name === 'NotFoundError') throw new Error('unavailable')
      throw error
    }
    if (this.lifetime.signal.aborted) {
      for (const track of stream.getTracks()) track.stop()
      throw new Error('cancelled')
    }
    this.stream = stream
    try {
      this.context = new AudioContext()
      this.analyser = this.context.createAnalyser()
      this.analyser.fftSize = this.samples.length
      this.context.createMediaStreamSource(stream).connect(this.analyser)
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (!this.lifetime.signal.aborted) onInterrupted?.('interrupted')
        }, { signal: this.lifetime.signal })
      }
      this.recorder = new MediaRecorder(stream)
      this.recorder.ondataavailable = (event) => {
        if (!this.lifetime.signal.aborted && event.data.size > 0) this.chunks.push(event.data)
      }
      this.recorder.start()
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  amplitude(): number {
    if (this.analyser === undefined) return 0
    this.analyser.getFloatTimeDomainData(this.samples)
    let sum = 0
    for (const sample of this.samples) sum += sample * sample
    return Math.sqrt(sum / this.samples.length)
  }

  async stop(maxDurationSeconds: number): Promise<Uint8Array> {
    const recorder = this.recorder
    const context = this.context
    if (recorder === undefined || context === undefined || recorder.state !== 'recording') {
      await this.dispose()
      throw new Error('empty')
    }
    try {
      await new Promise<void>((resolve, reject) => {
        recorder.onstop = () => { resolve() }
        recorder.onerror = () => { reject(new Error('empty')) }
        recorder.stop()
      })
      for (const track of this.stream?.getTracks() ?? []) track.stop()
      this.lifetime.signal.throwIfAborted()
      const blob = new Blob(this.chunks, { type: recorder.mimeType })
      if (blob.size === 0) throw new Error('empty')
      const decoded = await context.decodeAudioData(await blob.arrayBuffer())
      const frames = Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16_000))
      const offline = new OfflineAudioContext(1, frames, 16_000)
      const source = offline.createBufferSource()
      source.buffer = decoded
      source.connect(offline.destination)
      source.start()
      return encodeWave((await offline.startRendering()).getChannelData(0))
    } finally {
      await this.dispose()
    }
  }

  dispose(): Promise<void> {
    this.release ??= this.teardown()
    return this.release
  }

  private async teardown(): Promise<void> {
    this.lifetime.abort()
    if (this.recorder?.state === 'recording') this.recorder.stop()
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = undefined
    this.analyser = undefined
    this.chunks = []
    const context = this.context
    this.context = undefined
    try {
      if (context !== undefined && context.state !== 'closed') await context.close()
    } catch {
      // Tracks are already stopped; a slow close must not fail the recording.
    }
  }
}

/**
 * Read the microphone permission state without prompting.
 * @returns the browser's current answer, or `unsupported` without an audio stack.
 */
async function probePermission(): Promise<MicrophoneState> {
  if (navigator.mediaDevices === undefined) return 'unsupported'
  const permissions = navigator.permissions
  if (permissions === undefined || typeof permissions.query !== 'function') return 'prompt'
  try {
    const status = await permissions.query({ name: 'microphone' as PermissionName })
    return status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt'
  } catch {
    return 'prompt'
  }
}

/**
 * Prompt for microphone access and release the granted stream.
 * @returns whether the reader allowed the microphone.
 */
async function requestPermission(): Promise<boolean> {
  const devices = navigator.mediaDevices
  if (devices === undefined) return false
  try {
    const stream = await devices.getUserMedia({ audio: true })
    for (const track of stream.getTracks()) track.stop()
    return true
  } catch {
    return false
  }
}

/** The real browser audio port the plugin injects into the view. */
export const browserAudioPort: VoiceAudioPort = {
  createCapture: () => new BrowserCapture(),
  probePermission,
  requestPermission,
}
