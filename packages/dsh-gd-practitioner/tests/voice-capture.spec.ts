import { describe, expect, it } from 'vitest'

import { audioBase64, encodeWave } from '../src/client/voice/capture.js'

/** Read one ASCII tag out of the WAV header. */
function tag(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + 4))
}

describe('voice capture encoding', () => {
  it('writes the canonical 16 kHz mono PCM16 WAV header', () => {
    const samples = new Float32Array([0, 0.5, -0.5])
    const bytes = encodeWave(samples)
    const view = new DataView(bytes.buffer)

    expect(tag(bytes, 0)).toBe('RIFF')
    expect(view.getUint32(4, true)).toBe(bytes.length - 8)
    expect(tag(bytes, 8)).toBe('WAVE')
    expect(tag(bytes, 12)).toBe('fmt ')
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(tag(bytes, 36)).toBe('data')
    expect(view.getUint32(40, true)).toBe(samples.length * 2)
    expect(bytes.length).toBe(44 + samples.length * 2)
  })

  it('clamps floating-point samples into the signed 16-bit range', () => {
    const bytes = encodeWave(new Float32Array([0, 1, -1, 2, -2]))
    const view = new DataView(bytes.buffer)

    expect(view.getInt16(44, true)).toBe(0)
    expect(view.getInt16(46, true)).toBe(32_767)
    expect(view.getInt16(48, true)).toBe(-32_768)
    expect(view.getInt16(50, true)).toBe(32_767)
    expect(view.getInt16(52, true)).toBe(-32_768)
  })

  it('encodes the recording as plain base64 for the JSON Remote carrier', () => {
    const bytes = encodeWave(new Float32Array(4))
    const encoded = audioBase64(bytes)

    expect(encoded).not.toContain('data:')
    expect(new Uint8Array(atob(encoded).split('').map(char => char.charCodeAt(0)))).toEqual(bytes)
  })
})
