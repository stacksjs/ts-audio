import { describe, expect, test } from 'bun:test'
import { FlacOutputFormat } from '@ts-audio/flac'
import { Mp3OutputFormat } from '@ts-audio/mp3'
import { AacOutputFormat } from '@ts-audio/aac'
import { OggOutputFormat } from '@ts-audio/ogg'
import { WavOutputFormat } from '@ts-audio/wav'
import type { OutputFormat } from './muxer'
import { decodeAudio } from './audio-decode'
import { Conversion } from './conversion'
import { createInput } from './input'
import { Output } from './output'

const root = new URL('../../', import.meta.url).pathname
const wav = `${root}ts-audio/test/fixtures/voice/speech-s16-22k-mono.wav`
const flac = `${root}flac/test/fixtures/voice/voice-flac-stereo.flac`

async function cut(path: string, format: OutputFormat, options: { startTime?: number, endTime?: number }): Promise<{ mode: string, bytes: Uint8Array }> {
  const conversion = await Conversion.init({ input: createInput(await Bun.file(path).bytes()), output: new Output({ format }), options })
  try {
    return { mode: conversion.conversionMode, bytes: await conversion.execute() }
  }
  finally {
    await conversion.close()
  }
}

/** The source's samples from `start` to `end` seconds, as the cut should hold them. */
async function slice(path: string, start = 0, end = Infinity): Promise<Float32Array[]> {
  const { sampleRate, channels } = await decodeAudio(await Bun.file(path).bytes())
  return channels.map(channel => channel.subarray(Math.round(start * sampleRate), Number.isFinite(end) ? Math.round(end * sampleRate) : channel.length))
}

describe('cutting a copy to a time range', () => {
  // Before, a WAV cut from 0.25 to 0.6 seconds held 0.186: the packet the
  // start fell in was dropped for starting a rounding error before it.
  for (const [start, end] of [[0.25, 0.6], [0.25, undefined], [undefined, 0.6], [0.1857596, 0.3715193], [1, 1.0001]] as const) {
    test(`WAV from ${start ?? 'the start'} to ${end ?? 'the end'} is those very samples`, async () => {
      const { mode, bytes } = await cut(wav, new WavOutputFormat(), { startTime: start, endTime: end })
      expect(mode).toBe('copy')
      expect((await decodeAudio(bytes)).channels).toEqual(await slice(wav, start, end))
    })
  }

  test('FLAC to FLAC is cut to the sample, which its blocks are too long to copy for', async () => {
    const { mode, bytes } = await cut(flac, new FlacOutputFormat(), { startTime: 0.25, endTime: 0.6 })
    expect(mode).toBe('transcode')
    expect((await decodeAudio(bytes)).channels).toEqual(await slice(flac, 0.25, 0.6))
  })

  const compressed: [string, () => OutputFormat][] = [
    [`${root}mp3/test/fixtures/voice/voice-mp3-vbr.mp3`, () => new Mp3OutputFormat()],
    [`${root}aac/test/fixtures/voice/voice-aac-stereo.aac`, () => new AacOutputFormat()],
    [`${root}vorbis/test/fixtures/voice/voice-vorbis-stereo.ogg`, () => new OggOutputFormat()],
    [`${root}opus/test/fixtures/voice/voice-opus-silk.opus`, () => new OggOutputFormat()],
    [flac, () => new OggOutputFormat()],
  ]
  for (const [path, format] of compressed) {
    test(`${path.split('/').pop()}: a copied cut holds all of the range, give or take a packet`, async () => {
      // Before, the packet the start fell in was left out, and MP3 and Vorbis came out short.
      const { mode, bytes } = await cut(path, format(), { startTime: 0.25, endTime: 0.6 })
      expect(mode).toBe('copy')
      const input = createInput(bytes)
      const length = await input.getDuration()
      expect(length).toBeGreaterThanOrEqual(0.35)
      expect(length).toBeLessThan(0.35 + 2 * 4096 / 44100)
    })
  }
})
