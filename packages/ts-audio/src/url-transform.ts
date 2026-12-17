import { createHash } from 'node:crypto'

export type AudioUrlFormat = 'wav' | 'flac' | 'mp3' | 'ogg' | 'aac'

export interface AudioTransformSpec {
  metaOnly?: boolean
  waveform?: boolean
  waveformSamples?: number
  waveformFormat?: 'json' | 'svg'
  startSeconds?: number
  endSeconds?: number
  normalizeDb?: number
  fadeInSeconds?: number
  fadeOutSeconds?: number
  sampleRate?: number
  channels?: 1 | 2
  format?: AudioUrlFormat
}

function parseNum(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number.parseFloat(raw)
  return Number.isFinite(n) ? n : undefined
}

function parseBool(raw: string | null): boolean {
  if (!raw) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}

/**
 * Parse on-the-fly audio URL query parameters (`?meta=1`, `?waveform=1&samples=200&f=svg`,
 * `?start=5&end=30`, `?normalize=-14`, `?fadeIn=0.5&fadeOut=1`, `?channels=1`, `?f=wav|mp3|ogg`).
 */
export function parseAudioTransformQuery(
  input: URLSearchParams | string | Record<string, string | undefined>,
): AudioTransformSpec {
  const params = input instanceof URLSearchParams
    ? input
    : typeof input === 'string'
      ? new URLSearchParams(input.startsWith('?') ? input.slice(1) : input)
      : new URLSearchParams(
          Object.entries(input)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)]),
        )

  const waveform = parseBool(params.get('waveform')) || undefined
  const fRaw = (params.get('f') ?? params.get('format') ?? '').toLowerCase()
  const samples = parseNum(params.get('samples'))
  const sr = parseNum(params.get('sampleRate') ?? params.get('sr'))
  const ch = parseNum(params.get('channels') ?? params.get('ch'))
  const norm = parseNum(params.get('normalize'))
  const start = parseNum(params.get('start'))
  const end = parseNum(params.get('end'))
  const fadeIn = parseNum(params.get('fadeIn'))
  const fadeOut = parseNum(params.get('fadeOut'))

  return {
    metaOnly: parseBool(params.get('meta')) || undefined,
    waveform,
    waveformSamples: samples !== undefined ? Math.min(1024, Math.max(16, Math.round(samples))) : (waveform ? 160 : undefined),
    waveformFormat: waveform ? (fRaw === 'svg' ? 'svg' : 'json') : undefined,
    startSeconds: start !== undefined ? Math.max(0, start) : undefined,
    endSeconds: end !== undefined ? Math.max(0, end) : undefined,
    normalizeDb: norm !== undefined ? Math.min(0, Math.max(-36, norm)) : undefined,
    fadeInSeconds: fadeIn !== undefined ? Math.min(30, Math.max(0, fadeIn)) : undefined,
    fadeOutSeconds: fadeOut !== undefined ? Math.min(30, Math.max(0, fadeOut)) : undefined,
    sampleRate: sr !== undefined ? Math.min(96000, Math.max(8000, Math.round(sr))) : undefined,
    channels: ch === 1 ? 1 : ch === 2 ? 2 : undefined,
    format: !waveform && ['wav', 'flac', 'mp3', 'ogg', 'aac'].includes(fRaw) ? (fRaw as AudioUrlFormat) : undefined,
  }
}

export function canonicalAudioTransformKey(sourceEtag: string, spec: AudioTransformSpec): string {
  return createHash('sha256').update(JSON.stringify({ e: sourceEtag, ...spec })).digest('hex')
}

/**
 * Pure-TS PCM WAV peak extraction for instant server-side waveform generation with zero ffmpeg.
 */
export function extractWavPeaks(wavBytes: Uint8Array, samples = 160): {
  peaks: number[]
  sampleRate: number
  channels: number
  durationSeconds: number
} {
  if (wavBytes.byteLength < 44) {
    return { peaks: new Array<number>(samples).fill(0.05), sampleRate: 44100, channels: 1, durationSeconds: 0 }
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength)
  const channels = Math.max(1, view.getUint16(22, true))
  const sampleRate = Math.max(8000, view.getUint32(24, true))
  const bitsPerSample = Math.max(8, view.getUint16(34, true))
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8))

  // Locate 'data' chunk
  let offset = 12
  let dataStart = 44
  let dataSize = wavBytes.byteLength - 44
  while (offset + 8 <= wavBytes.byteLength) {
    const id = String.fromCharCode(wavBytes[offset]!, wavBytes[offset + 1]!, wavBytes[offset + 2]!, wavBytes[offset + 3]!)
    const size = view.getUint32(offset + 4, true)
    if (id === 'data') {
      dataStart = offset + 8
      dataSize = Math.min(size, wavBytes.byteLength - dataStart)
      break
    }
    offset += 8 + size + (size % 2)
  }

  const totalFrames = Math.floor(dataSize / (bytesPerSample * channels))
  const durationSeconds = totalFrames / sampleRate
  const bucketCount = Math.max(8, Math.min(1024, Math.floor(samples)))
  const framesPerBucket = Math.max(1, Math.floor(totalFrames / bucketCount))
  const peaks: number[] = []

  for (let b = 0; b < bucketCount; b++) {
    const startFrame = b * framesPerBucket
    const endFrame = Math.min(totalFrames, startFrame + framesPerBucket)
    let peak = 0
    for (let f = startFrame; f < endFrame; f++) {
      const pos = dataStart + f * channels * bytesPerSample
      if (pos + bytesPerSample > wavBytes.byteLength) break
      let sample = 0
      if (bytesPerSample === 2) {
        sample = Math.abs(view.getInt16(pos, true)) / 32768
      }
      else if (bytesPerSample === 1) {
        sample = Math.abs(wavBytes[pos]! - 128) / 128
      }
      if (sample > peak) peak = sample
    }
    peaks.push(Math.round(peak * 1000) / 1000)
  }

  return { peaks, sampleRate, channels, durationSeconds: Math.round(durationSeconds * 1000) / 1000 }
}

export function renderAudioWaveformSvg(
  peaks: readonly number[],
  options: { width?: number, height?: number, color?: string, barGap?: number, title?: string } = {},
): string {
  const width = options.width ?? 640
  const height = options.height ?? 96
  const color = options.color ?? 'var(--stx-accent, #0284c7)'
  const gap = options.barGap ?? 2
  const count = Math.max(1, peaks.length)
  const barW = Math.max(1, (width - gap * (count - 1)) / count)
  const mid = height / 2

  const rects = peaks.map((p, i) => {
    const amp = Math.min(1, Math.max(0.04, Math.abs(p)))
    const h = Math.max(2, amp * (height - 8))
    const x = Math.round(i * (barW + gap) * 100) / 100
    const y = Math.round((mid - h / 2) * 100) / 100
    return `<rect x="${x}" y="${y}" width="${Math.round(barW * 100) / 100}" height="${Math.round(h * 100) / 100}" rx="${Math.min(2, Math.round((barW / 2) * 100) / 100)}" fill="${color}"/>`
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${options.title ?? 'Audio Waveform'}" style="display:block;width:100%;height:auto">${rects.join('')}</svg>`
}
