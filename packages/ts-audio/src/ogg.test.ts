import type { AudioMetadata } from './types'
import { describe, expect, test } from 'bun:test'
import { FlacOutputFormat } from '@ts-audio/flac'
import { oggPageCrcMatches, OggOutputFormat, OggPager, packetsOfStream, parseOggPage, vorbisModeBlockFlags, xiphLace, xiphUnlace } from '@ts-audio/ogg'
import { parseVorbisIdentification, parseVorbisSetup, readOggPackets } from '@ts-audio/vorbis'
import { decodeAudio, decodeAudioPackets } from './audio-decode'
import { Conversion } from './conversion'
import { createInput } from './input'
import { Output } from './output'

const root = new URL('../../', import.meta.url).pathname
const vorbis = ['high', 'low', 'mono', 'stereo'].map(name => `${root}vorbis/test/fixtures/voice/voice-vorbis-${name}.ogg`)
const opus = ['celt', 'hybrid', 'silk'].map(name => `${root}opus/test/fixtures/voice/voice-opus-${name}.opus`)
// Made by libFLAC: flac --ogg --serial-number=1 -8 voice-flac-mono.flac
const oggFlac = `${root}ogg/test/fixtures/voice/voice-flac-mono.oga`
const nativeFlac = `${root}flac/test/fixtures/voice/voice-flac-stereo.flac`
const everyOgg = [...vorbis, ...opus, oggFlac, `${root}ts-audio/test/fixtures/tone.ogg`, `${root}ts-audio/test/fixtures/tone.opus`]

const name = (path: string): string => path.split('/').pop()!
const read = (path: string): Promise<Uint8Array> => Bun.file(path).bytes()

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

async function toOgg(bytes: Uint8Array, metadata?: AudioMetadata): Promise<{ bytes: Uint8Array, mode: string }> {
  const output = new Output({ format: new OggOutputFormat() })
  if (metadata)
    output.setMetadata(metadata)
  const conversion = await Conversion.init({ input: createInput(bytes), output })
  try {
    const mode = conversion.conversionMode
    return { bytes: await conversion.execute(), mode }
  }
  finally {
    await conversion.close()
  }
}

/** Every page of a file, checked as it is split. */
function pagesOf(bytes: Uint8Array): ReturnType<typeof parseOggPage>[] {
  const pages = []
  let at = 0
  while (at < bytes.length) {
    const page = parseOggPage(bytes, at)
    if (!page)
      throw new Error(`no whole page at ${at}`)
    const length = 27 + page.segmentCount + page.data.length
    if (!oggPageCrcMatches(bytes.subarray(at, at + length)))
      throw new Error(`page ${page.pageSequence} fails its CRC`)
    pages.push(page)
    at += length
  }
  return pages
}

describe('reading Ogg', () => {
  for (const path of everyOgg) {
    test(`${name(path)}: the duration is the decoded length, to the sample`, async () => {
      const bytes = await read(path)
      const input = createInput(bytes)
      const [track] = await input.getTracks()
      const decoded = await decodeAudio(bytes)
      expect(Math.round(await input.getDuration() * track.sampleRate)).toBe(decoded.channels[0].length)
    })
  }

  for (const path of vorbis) {
    test(`${name(path)}: the modes read from the end of the setup header agree with a full parse`, async () => {
      const { packets } = readOggPackets(await read(path))
      const modes = parseVorbisSetup(packets[2], parseVorbisIdentification(packets[0])).modes.map(mode => mode.blockFlag)
      expect(vorbisModeBlockFlags(packets[2])).toEqual(modes)
    })
  }

  test('a Vorbis track carries its three headers, so its packets decode on their own', async () => {
    // Before, the setup header came out as an audio packet and the track had
    // no description, so the packet path could not decode Ogg Vorbis at all.
    const bytes = await read(vorbis[3])
    const input = createInput(bytes)
    const track = (await input.getPrimaryTrack())!
    expect(xiphUnlace(track.codecDescription!)!.map(header => header[0])).toEqual([1, 3, 5])
    const viaPackets = await decodeAudioPackets(track, input.packets(track.id))
    const direct = await decodeAudio(bytes)
    // The packet path cannot trim the end, so it may run a little longer.
    expectIdentical(viaPackets.channels.map(channel => channel.subarray(0, direct.channels[0].length)), direct.channels)
  })

  test('Ogg FLAC reads at its real rate and length, and decodes like the file it came from', async () => {
    const [track] = await createInput(await read(oggFlac)).getTracks()
    expect(track).toMatchObject({ codec: 'flac', sampleRate: 44100, channels: 1, bitDepth: 16 })
    expectIdentical((await decodeAudio(await read(oggFlac))).channels, (await decodeAudio(await read(`${root}flac/test/fixtures/voice/voice-flac-mono.flac`))).channels)
  })
})

describe('writing Ogg', () => {
  for (const path of [...everyOgg, nativeFlac]) {
    test(`${name(path)}: a copy decodes to the very same samples, on valid pages`, async () => {
      const bytes = await read(path)
      const { bytes: copy, mode } = await toOgg(bytes)
      expect(mode).toBe('copy')
      expectIdentical((await decodeAudio(copy)).channels, (await decodeAudio(bytes)).channels)

      const pages = pagesOf(copy)
      expect(pages.map(page => page!.pageSequence)).toEqual(pages.map((_, i) => i))
      expect(pages.map(page => page!.headerType & 0x06)).toEqual(pages.map((_, i) => (i === 0 ? 0x02 : 0) | (i === pages.length - 1 ? 0x04 : 0)))
    })
  }

  test('tags and cover art come across, in every codec', async () => {
    const cover = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xFF) // spans many pages
    const tags: AudioMetadata = {
      title: 'Café — 東京',
      artist: 'Someone',
      trackNumber: 2,
      trackTotal: 9,
      replayGain: { trackGain: -3.25 },
      custom: { MOOD: 'calm' },
      coverArt: [{ data: cover, mimeType: 'image/png', description: 'Cover' }],
    }
    for (const path of [vorbis[0], opus[0], oggFlac]) {
      const { bytes } = await toOgg(await read(path), tags)
      // The source's own tags come across as well, under these.
      const { encoder: _, ...found } = await createInput(bytes).getMetadata()
      expect({ name: name(path), tags: found }).toEqual({ name: name(path), tags })
      // A long comment header must not upset the audio after it.
      expectIdentical((await decodeAudio(bytes)).channels, (await decodeAudio(await read(path))).channels)
    }
  })

  test('refuses a Vorbis track that arrives without its headers', async () => {
    const output = new Output({ format: new OggOutputFormat() })
    output.addAudioTrack({ codec: 'vorbis', sampleRate: 44100, channels: 2 })
    await expect(output.finalize()).rejects.toThrow(/three headers/)
  })
})

describe('Ogg pages', () => {
  test('a packet a whole number of 255s long ends with an empty segment, and reads back whole', () => {
    // Without that segment the packet runs on into the next one.
    const pager = new OggPager(1)
    const packets = [new Uint8Array(510).fill(1), new Uint8Array(3).fill(2), new Uint8Array(0), new Uint8Array(255 * 300).fill(3), new Uint8Array(4)]
    packets.forEach((packet, i) => pager.add(packet, BigInt(i + 1)))
    const pages = pager.finish().map(page => parseOggPage(page, 0)!)
    expect(pages[0].segmentTable.slice(0, 3)).toEqual([255, 255, 0])
    expect(packetsOfStream(pages).map(packet => packet.data)).toEqual(packets)
  })

  test('a page on which no packet ends has no granule, and the next continues the packet', () => {
    const pager = new OggPager(1)
    pager.add(new Uint8Array(255 * 600), 7n)
    const pages = pager.finish().map(page => parseOggPage(page, 0)!)
    expect(pages.map(page => page.granulePosition)).toEqual([-1n, -1n, 7n])
    expect(pages.map(page => page.headerType & 0x01)).toEqual([0, 1, 1])
  })

  test('a page that ends one packet and starts another keeps the first one\'s granule', () => {
    const pager = new OggPager(1)
    pager.add(new Uint8Array(10), 5n)
    pager.add(new Uint8Array(255 * 300), 9n)
    const pages = pager.finish().map(page => parseOggPage(page, 0)!)
    expect(pages[0].granulePosition).toBe(5n)
  })

  test('Xiph lacing round trips', () => {
    const packets = [new Uint8Array(300).fill(1), new Uint8Array(255).fill(2), new Uint8Array(9).fill(3)]
    expect(xiphUnlace(xiphLace(packets))).toEqual(packets)
  })
})

describe('what other software reads', () => {
  test.skipIf(!Bun.which('flac'))('libFLAC accepts Ogg FLAC written here, tags and all, and its MD5 holds', async () => {
    const dir = (await Bun.$`mktemp -d`.text()).trim()
    try {
      const flac = Bun.which('flac')!
      for (const [label, source] of [['copied', oggFlac], ['moved from .flac', nativeFlac]] as const) {
        const path = `${dir}/out.oga`
        await Bun.write(path, (await toOgg(await read(source), { title: 'x', coverArt: [{ data: new Uint8Array(5000), mimeType: 'image/png' }] })).bytes)
        const result = await Bun.$`${flac} --test ${path}`.quiet().nothrow()
        const said = result.stderr.toString()
        expect({ label, code: result.exitCode, md5Unset: said.includes('MD5 signature') }).toEqual({ label, code: 0, md5Unset: false })
      }
    }
    finally {
      await Bun.$`rm -rf ${dir}`
    }
  })

  test('the FLAC writer is unchanged by any of this', async () => {
    // A guard: moving the comment and picture code to core must not change .flac output.
    const output = new Output({ format: new FlacOutputFormat() })
    const conversion = await Conversion.init({ input: createInput(await read(nativeFlac)), output })
    const bytes = await conversion.execute()
    await conversion.close()
    expectIdentical((await decodeAudio(bytes)).channels, (await decodeAudio(await read(nativeFlac))).channels)
  })
})
