/**
 * Browser-owned microphone capture and native Web Audio resampling. The view
 * consumes this through {@link AudioCapturePort}, so the drill seam can be
 * tested with a stub instead of real hardware.
 */

/** Microphone state a pre-flight probe can read without showing a permission prompt. */
export type MicStatus = 'ready' | 'prompt' | 'denied' | 'unavailable'

/** Capture failure kinds the view localizes into a hint or a keyboard fallback. */
export class AudioCaptureError extends Error {
  constructor(readonly kind: 'unavailable' | 'permission' | 'empty') {
    super(kind)
    this.name = 'AudioCaptureError'
  }
}

/** One live recording; the view owns its lifetime. */
export interface AudioRecorder {
  /** Current RMS level in [0, 1]; zero outside capture. */
  amplitude(): number
  /** Finish capture and return a 16 kHz mono PCM16 WAV, clamped to the host duration cap. */
  stop(maxDurationSeconds?: number): Promise<Uint8Array>
  /** Release the microphone track and audio graph immediately. */
  dispose(): void
}

/** Microphone capability and recording seam injected into the drill view. */
export interface AudioCapturePort {
  /** Read the current permission state without prompting. */
  probe(): Promise<MicStatus>
  /** Ask for microphone access with a user gesture, then release the track. */
  request(): Promise<MicStatus>
  /** Acquire the microphone and start recording. */
  start(): Promise<AudioRecorder>
}

/** Longest formal turn the Host accepts; capture never exceeds it. */
const MAX_SECONDS = 120
const TARGET_RATE = 16_000

/**
 * Encode mono floating-point samples as the canonical PCM16 WAV the speech
 * Remote accepts.
 *
 * @param samples - resampled 16 kHz mono samples.
 * @returns complete little-endian WAV bytes.
 */
export function encodeWave(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string): void => {
    for (let index = 0; index < value.length; index++) bytes[at + index] = value.charCodeAt(index)
  }
  text(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, TARGET_RATE, true)
  view.setUint32(28, TARGET_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0))
    view.setInt16(44 + index * 2, Math.round(value * (value < 0 ? 32_768 : 32_767)), true)
  }
  return bytes
}

/**
 * Encode the recording for the JSON Remote carrier.
 *
 * @param bytes - complete WAV artifact.
 * @returns canonical base64 without a data URL prefix.
 */
export function audioBase64(bytes: Uint8Array): string {
  let text = ''
  for (let index = 0; index < bytes.length; index += 8192) {
    text += String.fromCharCode(...bytes.subarray(index, index + 8192))
  }
  return btoa(text)
}

function mediaDevices(): MediaDevices | undefined {
  if (typeof navigator === 'undefined') return undefined
  return navigator.mediaDevices
}

function captureErrorOf(error: unknown): AudioCaptureError {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return new AudioCaptureError('permission')
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return new AudioCaptureError('unavailable')
    }
  }
  return new AudioCaptureError('unavailable')
}

async function probeMicrophone(): Promise<MicStatus> {
  const devices = mediaDevices()
  if (devices === undefined || typeof devices.getUserMedia !== 'function') return 'unavailable'
  if (typeof MediaRecorder === 'undefined') return 'unavailable'
  try {
    if (typeof navigator.permissions?.query !== 'function') return 'prompt'
    const status = await navigator.permissions.query({ name: 'microphone' as PermissionName })
    if (status.state === 'granted') return 'ready'
    if (status.state === 'denied') return 'denied'
    return 'prompt'
  } catch {
    return 'prompt'
  }
}

async function requestMicrophone(): Promise<MicStatus> {
  const devices = mediaDevices()
  if (devices === undefined || typeof devices.getUserMedia !== 'function') return 'unavailable'
  try {
    const stream = await devices.getUserMedia({ audio: true, video: false })
    for (const track of stream.getTracks()) track.stop()
    return 'ready'
  } catch (error) {
    return captureErrorOf(error).kind === 'permission' ? 'denied' : 'unavailable'
  }
}

async function startRecording(): Promise<AudioRecorder> {
  const devices = mediaDevices()
  if (devices === undefined || typeof devices.getUserMedia !== 'function') {
    throw new AudioCaptureError('unavailable')
  }
  if (typeof MediaRecorder === 'undefined' || typeof AudioContext === 'undefined') {
    throw new AudioCaptureError('unavailable')
  }
  let stream: MediaStream
  try {
    stream = await devices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: false,
    })
  } catch (error) {
    throw captureErrorOf(error)
  }

  let context: AudioContext
  let analyser: AnalyserNode
  let recorder: MediaRecorder
  // Holds only a successfully constructed context, so the failure path below can
  // release it without claiming an object the constructor never produced.
  let opened: AudioContext | undefined
  const samples = new Float32Array(256)
  const chunks: Blob[] = []
  try {
    context = opened = new AudioContext()
    analyser = context.createAnalyser()
    analyser.fftSize = samples.length
    context.createMediaStreamSource(stream).connect(analyser)
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.start()
  } catch (error) {
    for (const track of stream.getTracks()) track.stop()
    // A live AudioContext outlives the failed recorder, so a failed start has to
    // close it or the tab leaks one audio graph per attempt.
    void opened?.close().catch(() => undefined)
    throw new AudioCaptureError('unavailable')
  }

  let disposed = false
  const release = (): void => {
    if (disposed) return
    disposed = true
    if (recorder.state === 'recording') recorder.stop()
    for (const track of stream.getTracks()) track.stop()
    void context.close().catch(() => undefined)
  }

  return {
    amplitude() {
      if (disposed) return 0
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      return Math.sqrt(sum / samples.length)
    },
    async stop(maxDurationSeconds = MAX_SECONDS) {
      if (disposed || recorder.state !== 'recording') {
        release()
        throw new AudioCaptureError('empty')
      }
      const blob = await new Promise<Blob>((resolve, reject) => {
        recorder.onstop = () => { resolve(new Blob(chunks, { type: recorder.mimeType })) }
        recorder.onerror = () => { reject(new AudioCaptureError('empty')) }
        recorder.stop()
      })
      for (const track of stream.getTracks()) track.stop()
      if (blob.size === 0) {
        release()
        throw new AudioCaptureError('empty')
      }
      try {
        const decoded = await context.decodeAudioData(await blob.arrayBuffer())
        const limit = Math.min(Math.max(1, maxDurationSeconds), MAX_SECONDS)
        const frames = Math.max(1, Math.floor(Math.min(decoded.duration, limit) * TARGET_RATE))
        const offline = new OfflineAudioContext(1, frames, TARGET_RATE)
        const source = offline.createBufferSource()
        source.buffer = decoded
        source.connect(offline.destination)
        source.start()
        const rendered = await offline.startRendering()
        return encodeWave(rendered.getChannelData(0))
      } finally {
        release()
      }
    },
    dispose: release,
  }
}

/** The production microphone port backed by `getUserMedia` and Web Audio. */
export function createBrowserAudioCapture(): AudioCapturePort {
  return {
    probe: probeMicrophone,
    request: requestMicrophone,
    start: startRecording,
  }
}
