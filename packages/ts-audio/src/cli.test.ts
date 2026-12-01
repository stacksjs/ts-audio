import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { decodeAudio } from './audio-decode'
import { decodeWav } from './audio-samples'
import { createInput } from './input'

const here = new URL('../', import.meta.url).pathname
const root = new URL('../../', import.meta.url).pathname
const cli = `${here}bin/cli.ts`
const flac = `${root}flac/test/fixtures/voice/voice-flac-mono.flac`
const opus = `${root}opus/test/fixtures/voice/voice-opus-celt.opus`
const mp3 = `${root}mp3/test/fixtures/voice/voice-mp3-vbr.mp3`

let dir = ''
beforeAll(async () => {
  dir = (await Bun.$`mktemp -d`.text()).trim()
})
afterAll(async () => {
  await Bun.$`rm -rf ${dir}`
})

/** Runs the command as a user would, and what it said. */
async function ts(...args: string[]): Promise<{ code: number, out: string, err: string }> {
  const result = await Bun.$`bun ${cli} ${args}`.cwd(dir).quiet().nothrow()
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('ts-audio convert', () => {
  test('a named PCM layout sets the depth written', async () => {
    // Before, --codec pcm_s24le wrote 16-bit.
    expect((await ts('convert', flac, 'a.wav', '--codec', 'pcm_s24le')).code).toBe(0)
    const wav = decodeWav(await Bun.file(`${dir}/a.wav`).bytes())
    expect(wav.codec).toBe('pcm_s24le')
    // 16-bit samples carried at 24 bits are the same samples.
    expect(wav.channels).toEqual((await decodeAudio(await Bun.file(flac).bytes())).channels)
  })

  test('a layout the encoder cannot write is refused by name', async () => {
    const { code, err } = await ts('convert', flac, 'b.wav', '--codec', 'pcm_f32le')
    expect(code).toBe(1)
    expect(err).toContain('writing pcm_f32le is not supported')
    expect(existsSync(`${dir}/b.wav`)).toBe(false)
  })

  test('options that are not numbers are refused, rather than read as NaN', async () => {
    // Before, --start abc wrote an empty WAV and reported success.
    for (const [option, value] of [['--start', 'abc'], ['--end', '1:xx'], ['--sample-rate', 'fast'], ['--channels', '1.5'], ['--bitrate', '0']]) {
      const { code, err } = await ts('convert', flac, 'c.wav', `${option}=${value}`)
      expect({ option, code, said: err.includes(`${option} must be`) }).toEqual({ option, code: 1, said: true })
    }
    expect(existsSync(`${dir}/c.wav`)).toBe(false)
  })

  test('times may be seconds, MM:SS or HH:MM:SS, and the end must follow the start', async () => {
    expect((await ts('convert', flac, 'd.wav', '--start', '0:00.5', '--end', '00:00:01.5')).code).toBe(0)
    expect(decodeWav(await Bun.file(`${dir}/d.wav`).bytes()).channels[0].length).toBe(44100)
    expect((await ts('convert', flac, 'e.wav', '--start', '2', '--end', '1')).err).toContain('--end (1) must come after --start (2)')
  })

  test('an .opus output is Ogg Opus, or nothing', async () => {
    // Before, FLAC went into Ogg under the .opus name, and MP3 was refused for want of a Vorbis encoder.
    expect((await ts('convert', flac, 'f.opus')).err).toContain('no opus encoder')
    expect((await ts('convert', mp3, 'g.opus')).err).toContain('no opus encoder')
    expect((await ts('convert', opus, 'h.opus')).code).toBe(0)
  })

  test('the output\'s extension is read on its own, whatever the path and case', async () => {
    expect((await ts('convert', flac, 'Upper.WAV')).code).toBe(0)
    const { err } = await ts('convert', flac, 'no-extension')
    expect(err).toContain('no-extension has no extension to say what to write; use .wav')
    expect((await ts('convert', flac, 'x.m4a')).err).toContain('Writing .m4a is not supported')
  })

  test('a usage error is said plainly, not as a stack trace', async () => {
    const { code, err } = await ts('convert', flac, 'u.wav', '--bitrate', '-3')
    expect(code).toBe(2)
    expect(err).toStartWith('Error: Unknown option `-3`')
    expect(err).not.toContain('    at ')
  })

  test('refuses to write over its input', async () => {
    await Bun.write(`${dir}/same.flac`, Bun.file(flac))
    expect((await ts('convert', 'same.flac', 'same.flac')).err).toContain('The output is the input')
  })
})

describe('ts-audio extract', () => {
  test('writes the track into the container its codec plays from, beside the input', async () => {
    // Before, it wrote the bare packets: Opus without Ogg, PCM without a WAV header.
    await Bun.write(`${dir}/my.song.ogg`, Bun.file(opus))
    expect((await ts('extract', 'my.song.ogg')).out).toContain('my.song.opus')
    const bytes = await Bun.file(`${dir}/my.song.opus`).bytes()
    expect((await createInput(bytes).getPrimaryTrack())!.codec).toBe('opus')
    expect((await decodeAudio(bytes)).channels).toEqual((await decodeAudio(await Bun.file(opus).bytes())).channels)
  })

  test('will not overwrite its input, which already is the track', async () => {
    await Bun.write(`${dir}/only.opus`, Bun.file(opus))
    const { code, err } = await ts('extract', 'only.opus')
    expect(code).toBe(1)
    expect(err).toContain('give --output')
  })

  test('--raw writes the packets alone', async () => {
    await Bun.write(`${dir}/frames.mp3`, Bun.file(mp3))
    expect((await ts('extract', 'frames.mp3', '--raw')).code).toBe(0)
    const raw = await Bun.file(`${dir}/frames.raw`).bytes()
    let length = 0
    for await (const packet of createInput(await Bun.file(mp3).bytes()).packets(1)) length += packet.data.length
    expect(raw.length).toBe(length)
  })
})

describe('ts-audio metadata', () => {
  test('ReplayGain and custom tags are spelled out, not [object Object]', async () => {
    const { Conversion } = await import('./conversion')
    const { Output } = await import('./output')
    const { FlacOutputFormat } = await import('@ts-audio/flac')
    const output = new Output({ format: new FlacOutputFormat() })
    output.setMetadata({ title: 'T', replayGain: { trackGain: -3.25, trackPeak: 0.9 }, custom: { MOOD: 'calm' }, coverArt: [{ data: new Uint8Array(100), mimeType: 'image/png' }] })
    const conversion = await Conversion.init({ input: createInput(await Bun.file(flac).bytes()), output })
    await Bun.write(`${dir}/tagged.flac`, await conversion.execute())

    const { out } = await ts('metadata', 'tagged.flac')
    expect(out).not.toContain('[object Object]')
    expect(out).toContain('ReplayGain: track -3.25 dB, track peak 0.9')
    expect(out).toContain('MOOD: calm')
    expect(out).toContain('Cover Art: 1 image(s)')

    // JSON gives each picture's size, not its bytes as an object of numbered keys.
    const json = JSON.parse((await ts('info', 'tagged.flac', '--json')).out)
    expect(json.metadata.coverArt[0]).toMatchObject({ mimeType: 'image/png', size: 100 })
  })
})

describe('the published command', () => {
  test.skipIf(!existsSync(`${here}dist/bin/cli.js`))('imports nothing an install of the package lacks', async () => {
    // 0.2.0's command imported @stacksjs/clapp, a dev dependency, and failed at once.
    const pkg = await Bun.file(`${here}package.json`).json()
    const installed = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})])
    const code = await Bun.file(`${here}dist/bin/cli.js`).text()
    const imported = [...code.matchAll(/(?:from\s*|import\(\s*)["']([^"'.][^"']*)["']/g)].map(match => match[1])
    const bare = imported.filter(name => !name.startsWith('node:')).map(name => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'))
    expect(bare.filter(name => !installed.has(name))).toEqual([])
  })
})
