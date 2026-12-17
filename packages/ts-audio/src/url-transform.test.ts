import { describe, expect, it } from 'bun:test'
import { canonicalAudioTransformKey, extractWavPeaks, parseAudioTransformQuery, renderAudioWaveformSvg } from './url-transform'

function buildToneWav(frames = 4410, sampleRate = 44100): Uint8Array {
  const dataBytes = frames * 2
  const buf = new Uint8Array(44 + dataBytes)
  const view = new DataView(buf.buffer)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  view.setUint32(4, 36 + dataBytes, true)
  buf.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6D, 0x74, 0x20], 8) // WAVEfmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  buf.set([0x64, 0x61, 0x74, 0x61], 36) // data
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < frames; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 20000)
    view.setInt16(44 + i * 2, val, true)
  }
  return buf
}

describe('ts-audio zero-ffmpeg URL transform API', () => {
  it('parses waveform, trim, normalize, and format params', () => {
    const spec = parseAudioTransformQuery('start=2&end=12&normalize=-14&channels=1&f=mp3')
    expect(spec.startSeconds).toBe(2)
    expect(spec.endSeconds).toBe(12)
    expect(spec.normalizeDb).toBe(-14)
    expect(spec.channels).toBe(1)
    expect(spec.format).toBe('mp3')
    expect(canonicalAudioTransformKey('etag-a', spec)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('extracts WAV peaks and renders SVG waveform with zero ffmpeg', () => {
    const wav = buildToneWav()
    const extracted = extractWavPeaks(wav, 32)
    expect(extracted.sampleRate).toBe(44100)
    expect(extracted.peaks.length).toBe(32)
    expect(extracted.peaks[0]).toBeGreaterThan(0.5)
    const svg = renderAudioWaveformSvg(extracted.peaks)
    expect(svg).toContain('<svg')
    expect(svg).toContain('<rect')
  })
})
