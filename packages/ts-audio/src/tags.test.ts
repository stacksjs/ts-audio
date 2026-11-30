import type { AudioMetadata } from './types'
import { describe, expect, test } from 'bun:test'
import { encodeFlac, FlacOutputFormat } from '@ts-audio/flac'
import { encodeId3v2, Mp3OutputFormat } from '@ts-audio/mp3'
import { WavOutputFormat } from '@ts-audio/wav'
import { decodeAudio } from './audio-decode'
import { decodeWav, encodeWav } from './audio-samples'
import { Conversion } from './conversion'
import { createInput } from './input'
import { Output } from './output'
import { encodeRiffInfo, encodeVorbisComment } from './tags'

const root = new URL('../../', import.meta.url).pathname
const voice = {
  wav: `${root}ts-audio/test/fixtures/voice/speech-s16-22k-mono.wav`,
  // Tagged by its encoder: title "Voice note", artist "ts-videos".
  mp3Tagged: `${root}mp3/test/fixtures/voice/voice-mp3-vbr.mp3`,
  mp3: `${root}mp3/test/fixtures/voice/voice-mp3-joint.mp3`,
  flac: `${root}flac/test/fixtures/voice/voice-flac-mono.flac`,
}

const cover = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5])

/** Every field, with text that needs more than ASCII. */
const everything: AudioMetadata = {
  title: 'Café — 東京',
  artist: 'Ünïcode Artist',
  album: 'Plain Album',
  albumArtist: 'Various',
  composer: 'Comp',
  genre: 'Speech',
  year: 2024,
  trackNumber: 3,
  trackTotal: 12,
  discNumber: 1,
  discTotal: 2,
  comment: 'a comment',
  lyrics: 'la la\nla',
  copyright: '(c) someone',
  encodedBy: 'someone',
  bpm: 120,
  isrc: 'USABC1234567',
  replayGain: { trackGain: -6.5, trackPeak: 0.98, albumGain: 1.25, albumPeak: 0.5 },
  custom: { MOOD: 'calm' },
  coverArt: [{ data: cover, mimeType: 'image/png', description: 'Cover' }],
}

/** What INFO can hold of `everything`. */
const infoFields: AudioMetadata = {
  title: everything.title,
  artist: everything.artist,
  album: everything.album,
  comment: everything.comment,
  copyright: everything.copyright,
  date: '2024',
  year: 2024,
  genre: everything.genre,
  trackNumber: everything.trackNumber,
}

function sine(length: number): Float32Array {
  return Float32Array.from({ length }, (_, i) => 0.5 * Math.sin(i / 10))
}

async function tagsOf(bytes: Uint8Array): Promise<AudioMetadata> {
  return createInput(bytes).getMetadata()
}

async function convert(path: string, format: WavOutputFormat | FlacOutputFormat | Mp3OutputFormat, metadata?: AudioMetadata): Promise<{ bytes: Uint8Array, mode: string }> {
  const output = new Output({ format })
  if (metadata)
    output.setMetadata(metadata)
  const conversion = await Conversion.init({ input: createInput(path), output, options: {} })
  try {
    const mode = conversion.conversionMode
    return { bytes: await conversion.execute(), mode }
  }
  finally {
    await conversion.close()
  }
}

describe('writing tags', () => {
  test('FLAC keeps every field, and the audio is untouched', async () => {
    const channels = [sine(5000)]
    const bytes = encodeFlac(channels, { sampleRate: 44100, metadata: everything })
    expect(await tagsOf(bytes)).toEqual({ ...everything, date: '2024' })
    expect((await decodeAudio(bytes)).channels[0]).toEqual((await decodeAudio(encodeFlac(channels, { sampleRate: 44100 }))).channels[0])
  })

  test('MP3 keeps every field ID3v2.3 has a frame for', async () => {
    const { bytes, mode } = await convert(voice.mp3, new Mp3OutputFormat(), everything)
    expect(mode).toBe('copy')
    expect(await tagsOf(bytes)).toEqual(everything)
    // Prepending a tag must not disturb the audio.
    const original = await decodeAudio(await Bun.file(voice.mp3).bytes())
    expect((await decodeAudio(bytes)).channels).toEqual(original.channels)
  })

  test('WAV keeps the fields RIFF INFO has room for, and the audio still reads', async () => {
    const channels = [sine(1000), sine(1000)]
    const bytes = encodeWav(channels, 8000, { metadata: everything })
    expect(await tagsOf(bytes)).toEqual(infoFields)
    expect(decodeWav(bytes).channels).toEqual(decodeWav(encodeWav(channels, 8000)).channels)
  })

  test('the WAV muxer writes the same INFO chunk', async () => {
    const { bytes, mode } = await convert(voice.wav, new WavOutputFormat(), everything)
    expect(mode).toBe('copy')
    expect(await tagsOf(bytes)).toEqual(infoFields)
    // The RIFF size still covers the file exactly.
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBe(bytes.length - 8)
  })

  test('nothing to write leaves the files as they were', () => {
    expect(encodeId3v2({})).toBeNull()
    expect(encodeRiffInfo({ albumArtist: 'not in INFO' })).toBeNull()
    expect(encodeWav([sine(10)], 8000, { metadata: {} })).toEqual(encodeWav([sine(10)], 8000))
    expect(encodeFlac([sine(100)], { sampleRate: 8000, metadata: {} })).toEqual(encodeFlac([sine(100)], { sampleRate: 8000 }))
  })

  test('refuses a custom name a Vorbis comment cannot hold', () => {
    expect(() => encodeVorbisComment({ custom: { 'A=B': 'x' } })).toThrow(/Vorbis comment name/)
  })
})

describe('conversions carry the source\'s tags', () => {
  const source = { title: 'Voice note', artist: 'ts-videos' }

  for (const [name, format, mode] of [
    ['an MP3 copy', new Mp3OutputFormat(), 'copy'],
    ['a FLAC re-encode', new FlacOutputFormat(), 'transcode'],
    ['a WAV re-encode', new WavOutputFormat(), 'transcode'],
  ] as const) {
    test(name, async () => {
      const result = await convert(voice.mp3Tagged, format)
      expect(result.mode).toBe(mode)
      expect(await tagsOf(result.bytes)).toMatchObject(source)
    })
  }

  test('a copy keeps the source\'s encoder name; a re-encode drops it, since it is no longer true', async () => {
    expect((await tagsOf((await convert(voice.mp3Tagged, new Mp3OutputFormat())).bytes)).encoder).toStartWith('LAME')
    expect((await tagsOf((await convert(voice.mp3Tagged, new FlacOutputFormat())).bytes)).encoder).toBeUndefined()
  })

  test('tags set on the output win over the source\'s', async () => {
    const { bytes } = await convert(voice.mp3Tagged, new FlacOutputFormat(), { title: 'Renamed' })
    expect(await tagsOf(bytes)).toMatchObject({ title: 'Renamed', artist: 'ts-videos' })
  })
})

describe('what other software reads', () => {
  test.skipIf(!Bun.which('metaflac') || !Bun.which('flac'))('libFLAC accepts the file and reads the tags and picture', async () => {
    const dir = (await Bun.$`mktemp -d`.text()).trim()
    try {
      const path = `${dir}/tagged.flac`
      // A copy, so the muxer's path is the one checked; the encoder shares it.
      await Bun.write(path, (await convert(voice.flac, new FlacOutputFormat(), everything)).bytes)
      expect((await Bun.$`${Bun.which('flac')!} --test --silent ${path}`.quiet().nothrow()).exitCode).toBe(0)

      const env = { ...process.env, LC_ALL: 'en_US.UTF-8' }
      const tags = await Bun.$`${Bun.which('metaflac')!} --export-tags-to=- ${path}`.env(env).text()
      expect(tags).toContain('TITLE=Café — 東京\n')
      expect(tags).toContain('TRACKNUMBER=3\n')
      expect(tags).toContain('REPLAYGAIN_TRACK_GAIN=-6.50 dB\n')
      const picture = await Bun.$`${Bun.which('metaflac')!} --export-picture-to=- ${path}`.arrayBuffer()
      expect(new Uint8Array(picture)).toEqual(cover)
    }
    finally {
      await Bun.$`rm -rf ${dir}`
    }
  })
})
