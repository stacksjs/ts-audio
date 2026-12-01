import { describe, expect, test } from 'bun:test'
import { Mp3OutputFormat, readMp3Frames } from '@ts-audio/mp3'
import { decodeAudio, decodeAudioPackets } from './audio-decode'
import { Conversion } from './conversion'
import { createInput } from './input'
import { Output } from './output'

const root = new URL('../../', import.meta.url).pathname
const voice = (name: string): string => `${root}mp3/test/fixtures/voice/voice-mp3-${name}.mp3`
// joint, mono and vbr carry LAME's tag; 8k and lsf were written without one.
const fixtures = ['joint', 'mono', 'vbr', '8k', 'lsf'].map(voice).concat(`${root}ts-audio/test/fixtures/tone.mp3`)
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

async function copy(bytes: Uint8Array, options: { startTime?: number } = {}): Promise<Uint8Array> {
  const conversion = await Conversion.init({ input: createInput(bytes), output: new Output({ format: new Mp3OutputFormat() }), options })
  expect(conversion.conversionMode).toBe('copy')
  try {
    return await conversion.execute()
  }
  finally {
    await conversion.close()
  }
}

/** The Xing or Info frame's tag and frame count, and LAME's delay and padding when it has them. */
function infoOf(bytes: Uint8Array): Record<string, unknown> | null {
  const { frames, info } = readMp3Frames(bytes)
  if (!info)
    return null
  // The frame just before the first frame of sound.
  const end = frames[0].byteOffset - bytes.byteOffset
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, end))
  const tag = text.includes('Xing') ? 'Xing' : text.includes('Info') ? 'Info' : 'VBRI'
  const at = text.lastIndexOf(tag)
  const count = new DataView(bytes.buffer, bytes.byteOffset).getUint32(at + 8)
  expect(count).toBe(frames.length)
  return { tag, frames: count, ...(info.hasGapless ? { delay: info.delay, padding: info.padding } : {}) }
}

describe('MP3 timing', () => {
  for (const path of fixtures) {
    test(`${name(path)}: the duration is the decoded length, to the sample`, async () => {
      // Before, the Xing frame counted as a frame of sound and LAME's delay
      // and padding were ignored: up to 3320 samples too long.
      const bytes = await read(path)
      const input = createInput(bytes)
      const [track] = await input.getTracks()
      expect(Math.round(await input.getDuration() * track.sampleRate)).toBe((await decodeAudio(bytes)).channels[0].length)
    })

    test(`${name(path)}: its packets decode to what decodeAudio gives`, async () => {
      const bytes = await read(path)
      const input = createInput(bytes)
      const track = (await input.getPrimaryTrack())!
      expectIdentical((await decodeAudioPackets(track, input.packets(track.id))).channels, (await decodeAudio(bytes)).channels)
    })
  }

  test('the Xing frame is not handed out as a packet', async () => {
    const bytes = await read(voice('joint'))
    const input = createInput(bytes)
    let packets = 0
    for await (const _ of input.packets(1)) packets++
    expect(packets).toBe(readMp3Frames(bytes).frames.length)
  })

  test('a VBR track gives its average bitrate, not its first frame\'s', async () => {
    const [track] = await createInput(await read(voice('vbr'))).getTracks()
    // Apple's afinfo says 71300 for this file.
    expect(Math.abs(track.bitrate! - 71_300)).toBeLessThan(100)
  })

  test('bytes that only look like a frame header are passed over', async () => {
    const bytes = await read(voice('mono'))
    const { frames } = readMp3Frames(bytes)
    const at = frames[5].byteOffset - bytes.byteOffset
    // Junk between frames, with a header in it that no frame follows.
    const junk = Uint8Array.of(0, 0x11, 0xFF, 0xFB, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8)
    const damaged = new Uint8Array(bytes.length + junk.length)
    damaged.set(bytes.subarray(0, at))
    damaged.set(junk, at)
    damaged.set(bytes.subarray(at), at + junk.length)
    let packets = 0
    for await (const _ of createInput(damaged).packets(1)) packets++
    expect(packets).toBe(frames.length)
  })
})

describe('writing MP3', () => {
  for (const path of fixtures) {
    test(`${name(path)}: a copy decodes to the very same samples, gapless trim and all`, async () => {
      const bytes = await read(path)
      const copied = await copy(bytes)
      expectIdentical((await decodeAudio(copied)).channels, (await decodeAudio(bytes)).channels)
      // And a copy of the copy is the copy: no second Xing frame, nothing drifts.
      expect(await copy(copied)).toEqual(copied)
    })
  }

  test('the copy says Info for CBR and Xing for VBR, with the frame count and LAME\'s numbers', async () => {
    const original = readMp3Frames(await read(voice('vbr'))).info
    expect(infoOf(await copy(await read(voice('vbr'))))).toEqual({ tag: 'Xing', frames: 33, delay: original!.delay, padding: original!.padding })
    expect(infoOf(await copy(await read(voice('joint'))))?.tag).toBe('Info')
    // No tag in the source, nothing to carry: a Xing frame, but no LAME numbers.
    expect(infoOf(await copy(await read(voice('8k'))))).toEqual({ tag: 'Info', frames: readMp3Frames(await read(voice('8k'))).frames.length })
  })

  test('a copy cut between packets claims no trim it no longer has', async () => {
    const copied = await copy(await read(voice('joint')), { startTime: 0.3 })
    expect(readMp3Frames(copied).info?.hasGapless).toBe(false)
    const input = createInput(copied)
    const [track] = await input.getTracks()
    expect(Math.round(await input.getDuration() * track.sampleRate)).toBe((await decodeAudio(copied)).channels[0].length)
  })

  test.skipIf(!Bun.which('afinfo'))('Apple\'s decoder reads the copy\'s priming and remainder as the original\'s', async () => {
    const dir = (await Bun.$`mktemp -d`.text()).trim()
    try {
      for (const path of [voice('joint'), voice('vbr'), `${root}ts-audio/test/fixtures/tone.mp3`]) {
        const out = `${dir}/copy.mp3`
        await Bun.write(out, await copy(await read(path)))
        const gapless = async (file: string): Promise<string | undefined> => (await Bun.$`afinfo ${file}`.text()).match(/audio \d+ valid frames.*/)?.[0]
        const expected = await gapless(path)
        expect(expected).toBeDefined()
        expect({ name: name(path), line: await gapless(out) }).toEqual({ name: name(path), line: expected })
      }
    }
    finally {
      await Bun.$`rm -rf ${dir}`
    }
  })
})
