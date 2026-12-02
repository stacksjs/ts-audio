import { describe, expect, test } from 'bun:test'
import { AacOutputFormat, readAdtsFrames } from '@ts-audio/aac'
import type { AudioMetadata } from './types'
import { Conversion } from './conversion'
import { Output } from './output'
import { decodeAudio, decodeAudioPackets } from './audio-decode'
import { createInput } from './input'

const root = new URL('../../', import.meta.url).pathname
const voice = (name: string): string => `${root}aac/test/fixtures/voice/voice-${name}.aac`
const fixtures = ['aac-lc', 'aac-stereo', 'he-aac'].map(voice).concat(`${root}ts-audio/test/fixtures/tone.aac`)
const read = (path: string): Promise<Uint8Array> => Bun.file(path).bytes()

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function syncsafe(n: number): number[] {
  return [(n >> 21) & 0x7F, (n >> 14) & 0x7F, (n >> 7) & 0x7F, n & 0x7F]
}

/** An ID3v2.4 tag, as HLS puts before each audio segment and ffmpeg writes. */
function id3(...frames: [string, Uint8Array][]): Uint8Array {
  const body = concat(...frames.map(([id, data]) => concat(new TextEncoder().encode(id), Uint8Array.from(syncsafe(data.length)), Uint8Array.of(0, 0), data)))
  return concat(Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, ...syncsafe(body.length)), body)
}

/** A v2.4 text frame in UTF-8. */
const text = (value: string): Uint8Array => concat(Uint8Array.of(3), new TextEncoder().encode(value))

/** HLS's timestamp frame: the segment's first sample on the 90 kHz MPEG-TS clock. */
const hlsTimestamp = id3(['PRIV', concat(new TextEncoder().encode('com.apple.streaming.transportStreamTimestamp\0'), Uint8Array.of(0, 0, 0, 0, 0, 0x01, 0x5F, 0x90))])

async function packetCount(bytes: Uint8Array): Promise<number> {
  let packets = 0
  for await (const _ of createInput(bytes).packets(1)) packets++
  return packets
}

describe('reading ADTS', () => {
  for (const path of fixtures) {
    test(`${path.split('/').pop()}: the duration is the decoded length, and the packets decode as the file does`, async () => {
      const bytes = await read(path)
      const input = createInput(bytes)
      const track = (await input.getPrimaryTrack())!
      const decoded = await decodeAudio(bytes)
      expect(Math.round(await input.getDuration() * track.sampleRate)).toBe(decoded.channels[0].length)
      expect((await decodeAudioPackets(track, input.packets(track.id))).channels).toEqual(decoded.channels)
    })
  }

  test('a stream behind an ID3 tag is read, as HLS segments and ffmpeg write it', async () => {
    // Before, the MP3 reader claimed any file that starts with a tag, found no frames, and said there was no audio.
    const bytes = await read(voice('aac-lc'))
    for (const tagged of [concat(hlsTimestamp, bytes), concat(hlsTimestamp, id3(['TIT2', text('Hi')]), bytes)]) {
      const input = createInput(tagged)
      expect(await input.getFormatName()).toBe('aac')
      expect((await decodeAudio(tagged)).channels).toEqual((await decodeAudio(bytes)).channels)
      expect(await packetCount(tagged)).toBe(readAdtsFrames(bytes).frames.length)
    }
  })

  test('a tag longer than the first look is looked past', async () => {
    const bytes = await read(voice('aac-lc'))
    const tagged = concat(id3(['APIC', new Uint8Array(200_000)]), bytes)
    expect(await createInput(tagged).getFormatName()).toBe('aac')
  })

  test('an MP3 behind a tag is still an MP3', async () => {
    const mp3 = await read(`${root}mp3/test/fixtures/voice/voice-mp3-joint.mp3`)
    expect(await createInput(concat(hlsTimestamp, mp3)).getFormatName()).toBe('mp3')
  })

  test('bytes that only look like a frame header are passed over', async () => {
    const bytes = await read(voice('aac-stereo'))
    const { frames } = readAdtsFrames(bytes)
    const at = frames[5].byteOffset - bytes.byteOffset
    // Junk between frames, with an ADTS header in it that no frame follows.
    const junk = Uint8Array.of(0, 0x11, 0xFF, 0xF1, 0x4C, 0x80, 0x10, 0x1F, 0xFC, 1, 2, 3)
    const damaged = concat(bytes.subarray(0, at), junk, bytes.subarray(at))
    expect(await packetCount(damaged)).toBe(frames.length)
    expect((await decodeAudio(damaged)).channels).toEqual((await decodeAudio(bytes)).channels)
  })

  test('a frame the file ends inside is left out', async () => {
    const bytes = await read(voice('aac-lc'))
    const { frames } = readAdtsFrames(bytes)
    expect(await packetCount(bytes.subarray(0, bytes.length - 10))).toBe(frames.length - 1)
  })

  test('the bitrate is the average, as Apple\'s afinfo has it', async () => {
    // afinfo: 55913, 59991 and 35839 bits per second.
    const rates = await Promise.all(['aac-lc', 'aac-stereo', 'he-aac'].map(async name => (await createInput(await read(voice(name))).getPrimaryTrack())!.bitrate!))
    expect(rates.map(rate => Math.round(rate / 10))).toEqual([5591, 5999, 3584])
  })

  test('a tag with nothing after it is no audio file', async () => {
    await expect(decodeAudio(concat(hlsTimestamp, new Uint8Array(500)))).rejects.toThrow()
  })
})

describe('ADTS tags', () => {
  const metadata: AudioMetadata = {
    title: 'Tïtle ✓',
    artist: 'Artist',
    album: 'Album',
    albumArtist: 'Album Artist',
    genre: 'Speech',
    year: 2024,
    trackNumber: 3,
    trackTotal: 12,
    comment: 'A comment',
    replayGain: { trackGain: -3.25, trackPeak: 0.9 },
    custom: { MOOD: 'calm' },
    coverArt: [{ data: new Uint8Array(100).fill(7), mimeType: 'image/png', description: 'Front Cover' }],
  }

  async function tagged(): Promise<Uint8Array> {
    const output = new Output({ format: new AacOutputFormat() })
    output.setMetadata(metadata)
    const conversion = await Conversion.init({ input: createInput(await read(voice('aac-lc'))), output })
    expect(conversion.conversionMode).toBe('copy')
    return conversion.execute()
  }

  test('a copy keeps the tags set on it, ahead of the same frames', async () => {
    // Before, ADTS wrote no tags and read none: every one was dropped.
    const bytes = await tagged()
    expect(await createInput(bytes).getMetadata()).toMatchObject(metadata)
    expect(readAdtsFrames(bytes).frames).toEqual(readAdtsFrames(await read(voice('aac-lc'))).frames)
  })

  test('the tags of a stream are carried into its copy', async () => {
    const conversion = await Conversion.init({ input: createInput(await tagged()), output: new Output({ format: new AacOutputFormat() }) })
    expect(await createInput(await conversion.execute()).getMetadata()).toMatchObject(metadata)
  })

  test('ffmpeg\'s tags are read: v2.4 in UTF-8, and a v1 tag at the end', async () => {
    const bytes = await read(voice('aac-lc'))
    const v1 = new Uint8Array(128)
    v1.set(new TextEncoder().encode('TAG'))
    v1.set(new TextEncoder().encode('Old Album'), 63)
    const file = concat(id3(['TIT2', text('Ffmpeg Tïtle')], ['TRCK', text('4/9')], ['TPE2', text('AA')]), bytes, v1)
    expect(await createInput(file).getMetadata()).toMatchObject({ title: 'Ffmpeg Tïtle', trackNumber: 4, trackTotal: 9, albumArtist: 'AA', album: 'Old Album' })
    expect(await packetCount(file)).toBe(readAdtsFrames(bytes).frames.length)
  })

  test.skipIf(!Bun.which('ffprobe'))('ffprobe reads the tags written', async () => {
    const dir = (await Bun.$`mktemp -d`.text()).trim()
    try {
      await Bun.write(`${dir}/t.aac`, await tagged())
      const tags = JSON.parse(await Bun.$`ffprobe -v error -show_entries format_tags -of json ${dir}/t.aac`.text()).format.tags
      expect(tags).toMatchObject({ title: 'Tïtle ✓', artist: 'Artist', album: 'Album', track: '3/12' })
    }
    finally {
      await Bun.$`rm -rf ${dir}`
    }
  })
})
