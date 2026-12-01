#!/usr/bin/env node
/* eslint-disable no-console */
import type { AudioMetadata, AudioTrack, ConversionOptions, OutputFormat } from '../src'
import { writeFile } from 'node:fs/promises'
import { extname, join, parse, resolve } from 'node:path'
import { CLI } from '@stacksjs/clapp'
import { version } from '../../../package.json'
import { Conversion, createSource, formatBitrate, formatDuration, formatFileSize, formatSampleRate, getChannelLayoutName, Input, Output } from '../src'

/** What `convert` writes, by extension. */
const EXTENSIONS = '.wav, .flac, .mp3, .aac, .ogg, .oga or .opus'

const cli = new CLI('ts-audio')

cli
  .command('info <input>', 'Display information about an audio file')
  .option('--json', 'Output as JSON', { default: false })
  .option('--verbose', 'Show detailed information', { default: false })
  .example('ts-audio info audio.mp3')
  .example('ts-audio info song.flac --json')
  .action(async (input: string, options: { json?: boolean, verbose?: boolean }) => {
    await run(async () => {
      const inputFile = new Input({ source: createSource(input) })

      const [tracks, metadata, duration, format] = await Promise.all([
        inputFile.getTracks(),
        inputFile.getMetadata(),
        inputFile.getDuration(),
        inputFile.getFormatName(),
      ])

      if (options.json) {
        console.log(JSON.stringify({ format, duration, tracks, metadata: jsonMetadata(metadata) }, null, 2))
      }
      else {
        console.log(`Format: ${format}`)
        console.log(`Duration: ${formatDuration(duration)}`)
        console.log(`\nTracks (${tracks.length}):`)

        for (const track of tracks) {
          console.log(`  Audio #${track.id}: ${track.codec}`)
          console.log(`    Sample rate: ${formatSampleRate(track.sampleRate)}`)
          console.log(`    Channels: ${track.channels} (${getChannelLayoutName(track.channels)})`)
          if (track.bitDepth) console.log(`    Bit depth: ${track.bitDepth}-bit`)
          if (track.bitrate) console.log(`    Bitrate: ${formatBitrate(track.bitrate)}`)
        }

        if (options.verbose && Object.keys(metadata).length > 0) {
          console.log('\nMetadata:')
          printMetadata(metadata, '  ')
        }
      }

      await inputFile.close()
    })
  })

cli
  .command('convert <input> <output>', 'Convert an audio file to another format')
  .option('--codec <codec>', 'Audio codec: pcm (or pcm_u8, pcm_s16le, pcm_s24le, pcm_s32le) or flac')
  .option('--bitrate <bitrate>', 'Audio bitrate in kbps')
  .option('--sample-rate <rate>', 'Sample rate in Hz')
  .option('--channels <channels>', 'Number of channels')
  .option('--start <time>', 'Start time (seconds or HH:MM:SS)')
  .option('--end <time>', 'End time (seconds or HH:MM:SS)')
  .option('--normalize', 'Normalize audio levels', { default: false })
  .option('--verbose', 'Show progress', { default: false })
  .example('ts-audio convert input.mp3 output.wav')
  .example('ts-audio convert input.flac output.wav --codec pcm_s24le')
  .example('ts-audio convert input.wav output.flac --sample-rate 48000')
  .action(async (input: string, output: string, options: Record<string, unknown>) => {
    await run(async () => {
      // Everything is checked before anything is read or written.
      const target = await outputFor(output)
      const conversionOptions: ConversionOptions = {}
      const codec = options.codec !== undefined ? String(options.codec) : target.codec
      if (codec) conversionOptions.audioCodec = codec as ConversionOptions['audioCodec']
      if (options.bitrate !== undefined) conversionOptions.audioBitrate = numberOption('bitrate', options.bitrate) * 1000
      if (options.sampleRate !== undefined) conversionOptions.sampleRate = numberOption('sample-rate', options.sampleRate, { integer: true })
      if (options.channels !== undefined) conversionOptions.channels = numberOption('channels', options.channels, { integer: true })
      if (options.start !== undefined) conversionOptions.startTime = parseTime('start', options.start)
      if (options.end !== undefined) conversionOptions.endTime = parseTime('end', options.end)
      if (conversionOptions.startTime !== undefined && conversionOptions.endTime !== undefined && conversionOptions.endTime <= conversionOptions.startTime)
        throw new Error(`--end (${options.end}) must come after --start (${options.start})`)
      if (options.normalize) conversionOptions.normalize = true
      if (resolve(input) === resolve(output))
        throw new Error('The output is the input; write to another file')

      console.log(`Converting ${input} to ${output}...`)
      const conversion = await Conversion.init({
        input: new Input({ source: createSource(input) }),
        output: new Output({ format: target.format }),
        options: conversionOptions,
      })

      if (options.verbose) {
        conversion.onProgress((progress) => {
          const percent = progress.percentage.toFixed(1)
          const time = formatDuration(progress.currentTime)
          const speed = progress.speed ? `(${progress.speed.toFixed(1)}x)` : ''
          process.stdout.write(`\rProgress: ${percent}% (${time}) ${speed}`)
        })
      }

      try {
        const result = await conversion.execute()
        await writeFile(output, result)
        if (options.verbose) console.log('')
        console.log(`Successfully converted to ${output} (${formatFileSize(result.byteLength)})`)
      }
      finally {
        await conversion.close()
      }
    })
  })

cli
  .command('extract <input>', 'Extract the audio track into a file of its own')
  .option('--output <file>', 'Output file (default: the input\'s name, with the codec\'s extension)')
  .option('--raw', 'Write the packets alone, with no container', { default: false })
  .example('ts-audio extract song.ogg --output song.opus')
  .example('ts-audio extract song.mp3 --output frames.raw --raw')
  .action(async (input: string, options: { output?: string, raw?: boolean }) => {
    await run(async () => {
      const inputFile = new Input({ source: createSource(input) })
      const track = await inputFile.getPrimaryTrack()
      if (!track)
        throw new Error('No audio tracks found')

      // The packets as they are, in the container their codec is played from.
      const home = options.raw ? null : await containerFor(track)
      const name = parse(input)
      const outputPath = options.output ?? join(name.dir, `${name.name}.${home?.extension ?? 'raw'}`)
      if (resolve(outputPath) === resolve(input))
        throw new Error(`The ${track.codec} track is already all of ${input}; give --output to write a copy`)
      console.log(`Extracting ${track.codec} audio from ${input}...`)

      let data: Uint8Array
      if (home) {
        const conversion = await Conversion.init({ input: inputFile, output: new Output({ format: home.format }) })
        try {
          data = await conversion.execute()
        }
        finally {
          await conversion.close()
        }
      }
      else {
        const packets: Uint8Array[] = []
        for await (const packet of inputFile.packets(track.id)) packets.push(packet.data)
        data = new Uint8Array(packets.reduce((sum, p) => sum + p.length, 0))
        let offset = 0
        for (const packet of packets) {
          data.set(packet, offset)
          offset += packet.length
        }
        await inputFile.close()
      }

      await writeFile(outputPath, data)
      console.log(`Extracted ${formatFileSize(data.length)} to ${outputPath}`)
    })
  })

cli
  .command('formats', 'List supported audio formats')
  .action(() => {
    console.log('Containers read:')
    console.log('  mp3, wav (and RF64), aac (ADTS), flac, ogg')
    console.log('')
    console.log('Containers written:')
    console.log('  mp3, wav (and RF64), aac (ADTS), flac, ogg')
    console.log('  Packets are copied through, not re-encoded; see "Codecs" below.')
    console.log('')
    console.log('Codecs decoded to samples:')
    console.log('  Lossy:    mp3, aac (LC, and the core of HE-AAC), opus, vorbis')
    console.log('  Lossless: flac, pcm (wav)')
    console.log('')
    console.log('Codecs encoded from samples:')
    console.log('  pcm (wav), flac. None of the lossy codecs.')
    console.log('  convert writes WAV or FLAC from any input it can decode, and')
    console.log('  copies packets unchanged when nothing about the audio changes.')
    console.log('')
    console.log('Sample Rates:')
    console.log('  8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000 Hz')
    console.log('')
    console.log('Bit Depths:')
    console.log('  8-bit, 16-bit, 24-bit, 32-bit (integer)')
    console.log('  32-bit, 64-bit (float)')
  })

cli
  .command('metadata <input>', 'Display audio file metadata')
  .option('--json', 'Output as JSON', { default: false })
  .example('ts-audio metadata song.mp3')
  .example('ts-audio metadata album.flac --json')
  .action(async (input: string, options: { json?: boolean }) => {
    await run(async () => {
      const inputFile = new Input({ source: createSource(input) })
      const metadata = await inputFile.getMetadata()

      if (options.json)
        console.log(JSON.stringify(jsonMetadata(metadata), null, 2))
      else if (Object.keys(metadata).length === 0)
        console.log('No metadata found')
      else
        printMetadata(metadata, '')

      await inputFile.close()
    })
  })

cli.command('version', 'Show the version').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
// A usage error (an unknown option, a missing argument): what it says, not a stack trace.
Promise.resolve().then(() => cli.parse()).catch((error: { message?: string, exitCode?: number }) => {
  console.error(`Error: ${error.message ?? String(error)}`)
  process.exit(error.exitCode ?? 1)
})

/** Runs a command, and on failure says why and exits 1. */
async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action()
  }
  catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

/** The container an output's extension names, and the codec it implies when the container alone does not (.opus). */
async function outputFor(path: string): Promise<{ format: OutputFormat, codec?: string }> {
  const extension = extname(path).slice(1).toLowerCase()
  switch (extension) {
    case 'wav':
    case 'wave':
      return { format: new (await import('@ts-audio/wav')).WavOutputFormat() as unknown as OutputFormat }
    case 'flac':
      return { format: new (await import('@ts-audio/flac')).FlacOutputFormat() as unknown as OutputFormat }
    case 'mp3':
      return { format: new (await import('@ts-audio/mp3')).Mp3OutputFormat() as unknown as OutputFormat }
    case 'aac':
    case 'adts':
      return { format: new (await import('@ts-audio/aac')).AacOutputFormat() as unknown as OutputFormat }
    case 'ogg':
    case 'oga':
      return { format: new (await import('@ts-audio/ogg')).OggOutputFormat() as unknown as OutputFormat }
    case 'opus':
      // An .opus file is Ogg Opus: anything else in it is not what the name says.
      return { format: new (await import('@ts-audio/ogg')).OggOutputFormat() as unknown as OutputFormat, codec: 'opus' }
    case '':
      throw new Error(`${path} has no extension to say what to write; use ${EXTENSIONS}`)
    default:
      throw new Error(`Writing .${extension} is not supported; use ${EXTENSIONS}`)
  }
}

/** Where a track's packets go on their own: the container its codec is played from. */
async function containerFor(track: AudioTrack): Promise<{ format: OutputFormat, extension: string }> {
  const codec = track.codec
  const extension = codec.startsWith('pcm') ? 'wav' : codec === 'vorbis' ? 'ogg' : codec
  if (!['wav', 'mp3', 'aac', 'flac', 'opus', 'ogg'].includes(extension))
    throw new Error(`No container here carries ${codec}; use --raw for the packets alone`)
  return { format: (await outputFor(`x.${extension}`)).format, extension }
}

/** A number option, refused by name when it is not one. */
function numberOption(name: string, value: unknown, options: { integer?: boolean } = {}): number {
  const integer = options.integer === true
  const number = Number(value)
  if (String(value).trim() === '' || !Number.isFinite(number) || number <= 0 || (integer && !Number.isInteger(number)))
    throw new Error(`--${name} must be a positive ${integer ? 'whole number' : 'number'}, not "${value}"`)
  return number
}

/** Seconds, from `12.5`, `MM:SS` or `HH:MM:SS` (seconds may have a fraction). */
function parseTime(name: string, value: unknown): number {
  const text = String(value).trim()
  const match = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(text)
  if (!match)
    throw new Error(`--${name} must be seconds or HH:MM:SS, not "${value}"`)
  const [, hours = '0', minutes = '0', seconds] = match
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

function formatKey(key: string): string {
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase())
}

/** Tags one to a line: ReplayGain spelled out, custom tags by their own names, cover art by type and size. */
function printMetadata(metadata: AudioMetadata, indent: string): void {
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined || key === 'coverArt')
      continue
    if (key === 'replayGain') {
      const gain = value as NonNullable<AudioMetadata['replayGain']>
      const parts = [
        gain.trackGain !== undefined && `track ${gain.trackGain.toFixed(2)} dB`,
        gain.trackPeak !== undefined && `track peak ${gain.trackPeak}`,
        gain.albumGain !== undefined && `album ${gain.albumGain.toFixed(2)} dB`,
        gain.albumPeak !== undefined && `album peak ${gain.albumPeak}`,
      ].filter(Boolean)
      console.log(`${indent}ReplayGain: ${parts.join(', ')}`)
    }
    else if (key === 'custom') {
      for (const [name, text] of Object.entries(value as Record<string, string>)) console.log(`${indent}${name}: ${text}`)
    }
    else {
      console.log(`${indent}${formatKey(key)}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
    }
  }

  const art = metadata.coverArt ?? []
  if (art.length > 0) {
    console.log(`${indent}Cover Art: ${art.length} image(s)`)
    for (const image of art)
      console.log(`${indent}  - ${image.description || 'Untitled'}: ${image.mimeType} (${formatFileSize(image.data.length)})`)
  }
}

/** Metadata for JSON: each picture by its size, not its bytes. */
function jsonMetadata(metadata: AudioMetadata): Record<string, unknown> {
  if (!metadata.coverArt)
    return { ...metadata }
  return { ...metadata, coverArt: metadata.coverArt.map(({ data, ...rest }) => ({ ...rest, size: data.length })) }
}
