import { describe, expect, test } from 'bun:test'
import { WavOutputFormat } from '@ts-audio/wav'
import { decodeAudio, decodeAudioPackets } from './audio-decode'
import { decodeWav, pcmCodec, pcmPacketDecoder } from './audio-samples'
import { Conversion } from './conversion'
import { createInput } from './input'
import { Output } from './output'

const PCM = 1
const FLOAT = 3
const ALAW = 6
const MULAW = 7
const EXTENSIBLE = 0xFFFE

/**
 * A WAV of the given layout, its samples filled with a pattern -- any bytes are
 * valid a-law, mu-law and integer samples. Floats are written as a sine.
 */
function makeWav(tag: number, bits: number, options: { extensible?: boolean, channels?: number, frames?: number } = {}): Uint8Array {
  const channels = options.channels ?? 2
  const frames = options.frames ?? 10_000 // more than one 4096-frame packet
  const width = bits / 8
  const data = new Uint8Array(frames * channels * width)
  const view = new DataView(data.buffer)
  for (let i = 0; i < frames * channels; i++) {
    const at = i * width
    if (tag === FLOAT && bits === 32) view.setFloat32(at, 0.5 * Math.sin(i / 7), true)
    else if (tag === FLOAT && bits === 64) view.setFloat64(at, 0.5 * Math.sin(i / 7), true)
    else for (let b = 0; b < width; b++) data[at + b] = (i * 31 + b * 17) & 0xFF
  }
  const fmtSize = options.extensible ? 40 : 16
  const out = new Uint8Array(12 + 8 + fmtSize + 8 + data.length)
  const o = new DataView(out.buffer)
  const text = (at: number, value: string): void => {
    for (let i = 0; i < 4; i++) out[at + i] = value.charCodeAt(i)
  }
  text(0, 'RIFF')
  o.setUint32(4, out.length - 8, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  o.setUint32(16, fmtSize, true)
  o.setUint16(20, options.extensible ? EXTENSIBLE : tag, true)
  o.setUint16(22, channels, true)
  o.setUint32(24, 8000, true)
  o.setUint32(28, 8000 * channels * width, true)
  o.setUint16(32, channels * width, true)
  o.setUint16(34, bits, true)
  if (options.extensible) {
    o.setUint16(36, 22, true)
    o.setUint16(38, bits, true)
    o.setUint32(40, 3, true) // front left and right
    o.setUint16(44, tag, true) // the sub-format GUID starts with the tag
    out.set([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71], 46)
  }
  text(20 + fmtSize, 'data')
  o.setUint32(24 + fmtSize, data.length, true)
  out.set(data, 28 + fmtSize)
  return out
}

/** The format tag a WAV was written with. */
function formatTag(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset).getUint16(20, true)
}

function expectIdentical(actual: Float32Array[], expected: Float32Array[]): void {
  expect(actual).toHaveLength(expected.length)
  for (let c = 0; c < expected.length; c++) {
    expect(actual[c].length).toBe(expected[c].length)
    for (let i = 0; i < expected[c].length; i++) {
      if (actual[c][i] !== expected[c][i])
        throw new Error(`channel ${c} sample ${i}: ${actual[c][i]}, expected ${expected[c][i]}`)
    }
  }
}

const layouts = [
  { name: '8-bit unsigned', tag: PCM, bits: 8, codec: 'pcm_u8' },
  { name: '16-bit', tag: PCM, bits: 16, codec: 'pcm_s16le' },
  { name: '24-bit', tag: PCM, bits: 24, codec: 'pcm_s24le' },
  { name: '32-bit', tag: PCM, bits: 32, codec: 'pcm_s32le' },
  { name: '32-bit float', tag: FLOAT, bits: 32, codec: 'pcm_f32le' },
  { name: '64-bit float', tag: FLOAT, bits: 64, codec: 'pcm_f64le' },
  { name: 'A-law', tag: ALAW, bits: 8, codec: 'pcm_alaw' },
  { name: 'mu-law', tag: MULAW, bits: 8, codec: 'pcm_mulaw' },
] as const

describe('a WAV track names its codec as the decoders do', () => {
  for (const layout of layouts) {
    test(`${layout.name}: ${layout.codec}, from the container and from the direct reader alike`, async () => {
      const bytes = makeWav(layout.tag, layout.bits)
      const [track] = await createInput(bytes).getTracks()
      expect(track.codec).toBe(layout.codec)
      expect(decodeWav(bytes).codec).toBe(layout.codec)
    })

    test(`${layout.name}: its packets decode to what decodeAudio gives`, async () => {
      // Before, the track said only "pcm", which no decoder takes.
      const bytes = makeWav(layout.tag, layout.bits)
      const input = createInput(bytes)
      const track = (await input.getPrimaryTrack())!
      expectIdentical((await decodeAudioPackets(track, input.packets(track.id))).channels, (await decodeAudio(bytes)).channels)
    })

    test(`${layout.name}: a copy keeps the format, so the samples come back the same`, async () => {
      // Before, a float copy was labelled integer PCM -- noise at 32 bits, an
      // unreadable file at 64 -- and A-law and mu-law were labelled PCM too.
      const bytes = makeWav(layout.tag, layout.bits)
      const conversion = await Conversion.init({ input: createInput(bytes), output: new Output({ format: new WavOutputFormat() }) })
      expect(conversion.conversionMode).toBe('copy')
      const copy = await conversion.execute()
      await conversion.close()
      expect(formatTag(copy)).toBe(layout.tag)
      expectIdentical(decodeWav(copy).channels, decodeWav(bytes).channels)
    })
  }

  test('WAVE_FORMAT_EXTENSIBLE is named by its sub-format', async () => {
    const [track] = await createInput(makeWav(FLOAT, 32, { extensible: true })).getTracks()
    expect(track.codec).toBe('pcm_f32le')
  })
})

describe('PCM codec names', () => {
  test('one byte has no byte order, so 8-bit and companded names carry none', () => {
    expect(pcmCodec('u8')).toBe('pcm_u8')
    expect(pcmCodec('alaw')).toBe('pcm_alaw')
    expect(pcmCodec('mulaw')).toBe('pcm_mulaw')
    expect(pcmCodec('s16')).toBe('pcm_s16le')
    expect(pcmCodec('f32', false)).toBe('pcm_f32be')
  })

  test('the PCM decoder reads pcm_u8 as unsigned, and refuses a layout it does not know', () => {
    const track = { type: 'audio', id: 1, index: 0, codec: 'pcm_u8', sampleRate: 8000, channels: 1, isDefault: true } as const
    const chunk = pcmPacketDecoder(track).decode({ data: new Uint8Array([0, 128, 255]), timestamp: 0, duration: 0, isKeyframe: true, trackId: 1 })
    expect(Array.from(chunk!.channels[0])).toEqual([-1, 0, 127 / 128])
    expect(() => pcmPacketDecoder({ ...track, codec: 'pcm_s12le' })).toThrow(/not supported/)
  })
})
