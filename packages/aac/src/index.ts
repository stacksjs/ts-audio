/**
 * AAC codec package for ts-audio
 * Implements ADTS (Audio Data Transport Stream) format demuxing/muxing
 */

import type { Source, Target, AudioTrack, AudioMetadata, EncodedPacket, AudioCodec, ID3v2Tag } from '@ts-audio/core'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader, encodeId3v2, id3ToMetadata, id3v2Length, parseId3v1, parseId3v2 } from '@ts-audio/core'

// AAC sample rates
const AAC_SAMPLE_RATES: (number | null)[] = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
  null, null, null,
]

// AAC profiles
const AAC_PROFILES = ['AAC-Main', 'AAC-LC', 'AAC-SSR', 'AAC-LTP'] as const

/** Samples in an ADTS frame of one raw data block. */
const SAMPLES_PER_FRAME = 1024

/** What canRead looks at: room for an ID3 tag and the frames after it. */
const HEAD_LENGTH = 64 * 1024
type AacProfile = typeof AAC_PROFILES[number]

interface AdtsHeader {
  syncWord: number
  id: number // MPEG identifier (0 = MPEG-4, 1 = MPEG-2)
  layer: number
  protectionAbsent: boolean
  profile: number // Object type - 1
  samplingFrequencyIndex: number
  privateBit: boolean
  channelConfiguration: number
  originalCopy: boolean
  home: boolean
  copyrightIdBit: boolean
  copyrightIdStart: boolean
  frameLength: number
  bufferFullness: number
  numberOfRawDataBlocksInFrame: number
  crcCheck?: number
}

interface AdtsFrame {
  header: AdtsHeader
  data: Uint8Array
  offset: number
  timestamp: number
}

function parseAdtsHeader(data: Uint8Array, offset: number): AdtsHeader | null {
  if (offset + 7 > data.length) return null

  // Check sync word (12 bits, all 1s)
  if (data[offset] !== 0xFF || (data[offset + 1] & 0xF0) !== 0xF0) {
    return null
  }

  const b1 = data[offset + 1]
  const b2 = data[offset + 2]
  const b3 = data[offset + 3]
  const b4 = data[offset + 4]
  const b5 = data[offset + 5]
  const b6 = data[offset + 6]

  const id = (b1 >> 3) & 0x01
  const layer = (b1 >> 1) & 0x03
  const protectionAbsent = (b1 & 0x01) === 1
  const profile = (b2 >> 6) & 0x03
  const samplingFrequencyIndex = (b2 >> 2) & 0x0F
  const privateBit = ((b2 >> 1) & 0x01) === 1
  const channelConfiguration = ((b2 & 0x01) << 2) | ((b3 >> 6) & 0x03)
  const originalCopy = ((b3 >> 5) & 0x01) === 1
  const home = ((b3 >> 4) & 0x01) === 1
  const copyrightIdBit = ((b3 >> 3) & 0x01) === 1
  const copyrightIdStart = ((b3 >> 2) & 0x01) === 1
  const frameLength = ((b3 & 0x03) << 11) | (b4 << 3) | ((b5 >> 5) & 0x07)
  const bufferFullness = ((b5 & 0x1F) << 6) | ((b6 >> 2) & 0x3F)
  const numberOfRawDataBlocksInFrame = b6 & 0x03

  // Validate
  if (layer !== 0) return null // Must be 0 for AAC
  if (samplingFrequencyIndex > 12) return null
  if (frameLength < (protectionAbsent ? 7 : 9)) return null

  const header: AdtsHeader = {
    syncWord: 0xFFF,
    id,
    layer,
    protectionAbsent,
    profile,
    samplingFrequencyIndex,
    privateBit,
    channelConfiguration,
    originalCopy,
    home,
    copyrightIdBit,
    copyrightIdStart,
    frameLength,
    bufferFullness,
    numberOfRawDataBlocksInFrame,
  }

  // Read CRC if present
  if (!protectionAbsent && offset + 9 <= data.length) {
    header.crcCheck = (data[offset + 7] << 8) | data[offset + 8]
  }

  return header
}

/** Where the data starts after its ID3v2 tags: HLS audio segments carry one, as ffmpeg can be told to write. */
function skipId3(bytes: Uint8Array): number {
  let at = 0
  for (let length = id3v2Length(bytes, at); length; length = id3v2Length(bytes, at)) at += length
  return at
}

/**
 * The ID3 tags around an ADTS stream: the v2 tags before it, as HLS segments
 * and ffmpeg write them, and a v1 tag after it.
 */
function readTags(bytes: Uint8Array): AudioMetadata {
  const frames: ID3v2Tag['frames'] = []
  let first: ID3v2Tag | null = null
  for (let at = 0, length = id3v2Length(bytes, at); length; at += length, length = id3v2Length(bytes, at)) {
    const tag = parseId3v2(bytes.subarray(at, at + length))
    if (!tag)
      break
    first ??= tag
    frames.push(...tag.frames)
  }
  return id3ToMetadata(parseId3v1(bytes), first && { ...first, frames })
}

/** Whether two headers are of one stream: what a frame that follows another must share with it. */
function sameAdtsStream(a: AdtsHeader, b: AdtsHeader): boolean {
  return a.id === b.id && a.profile === b.profile && a.samplingFrequencyIndex === b.samplingFrequencyIndex && a.channelConfiguration === b.channelConfiguration
}

/** A header the next frame confirms (or that ends the data): what tells a frame from bytes that look like one. */
function confirmedAdtsHeader(bytes: Uint8Array, at: number): AdtsHeader | null {
  const header = parseAdtsHeader(bytes, at)
  if (!header)
    return null
  const next = at + header.frameLength
  if (next + 7 > bytes.length)
    return next <= bytes.length ? header : null
  const following = parseAdtsHeader(bytes, next)
  return following && sameAdtsStream(header, following) ? header : null
}

/** How far into the data the first frame may start: tags padded with zeros, a little junk. */
const SEARCH_LIMIT = 64 * 1024

/** The first ADTS frame of the data, after its ID3v2 tags. */
function firstAdtsFrame(bytes: Uint8Array): { at: number, header: AdtsHeader } | null {
  const start = skipId3(bytes)
  for (let at = start; at < Math.min(bytes.length - 7, start + SEARCH_LIMIT); at++) {
    if (bytes[at] !== 0xFF)
      continue
    const header = confirmedAdtsHeader(bytes, at)
    if (header)
      return { at, header }
  }
  return null
}

/** Whether the data is an ADTS stream: a frame the next one confirms, at the start or after ID3v2 tags. */
export function isAdts(bytes: Uint8Array): boolean {
  const start = skipId3(bytes)
  if (start === 0 && bytes[0] !== 0xFF)
    return false
  return firstAdtsFrame(bytes) !== null
}

/**
 * The frames of an ADTS stream, headers and all, as a decoder takes them.
 * Tags and junk between frames are passed over, and a header in them counts
 * only when the frame after it confirms it; a frame the data ends inside is
 * left out. Every frame is of the first frame's stream.
 */
export function readAdtsFrames(bytes: Uint8Array): { frames: Uint8Array[], header: AdtsHeader } {
  const first = firstAdtsFrame(bytes)
  if (!first)
    throw new Error('No ADTS frames found')
  const frames: Uint8Array[] = []
  let at = first.at
  let synced = true
  while (at + 7 <= bytes.length) {
    const header = synced ? parseAdtsHeader(bytes, at) : confirmedAdtsHeader(bytes, at)
    if (header && sameAdtsStream(header, first.header)) {
      if (at + header.frameLength > bytes.length)
        break
      frames.push(bytes.subarray(at, at + header.frameLength))
      at += header.frameLength
      synced = true
      continue
    }
    synced = false
    at++
  }
  return { frames, header: first.header }
}

function createAdtsHeader(
  profile: number,
  sampleRateIndex: number,
  channels: number,
  frameLength: number,
): Uint8Array {
  const header = new Uint8Array(7)

  // Sync word (12 bits)
  header[0] = 0xFF
  header[1] = 0xF1 // MPEG-4, Layer 0, no CRC

  // Profile, sample rate, private bit, channel config (first bit)
  header[2] = ((profile & 0x03) << 6) | ((sampleRateIndex & 0x0F) << 2) | ((channels >> 2) & 0x01)

  // Channel config (lower 2 bits), original/copy, home, copyright, frame length (upper 2 bits)
  header[3] = ((channels & 0x03) << 6) | ((frameLength >> 11) & 0x03)

  // Frame length (middle 8 bits)
  header[4] = (frameLength >> 3) & 0xFF

  // Frame length (lower 3 bits), buffer fullness (upper 5 bits)
  header[5] = ((frameLength & 0x07) << 5) | 0x1F // Buffer fullness = VBR

  // Buffer fullness (lower 6 bits), number of raw data blocks
  header[6] = 0xFC // Buffer fullness = VBR, 0 raw data blocks

  return header
}

function getSampleRateIndex(sampleRate: number): number {
  const index = AAC_SAMPLE_RATES.indexOf(sampleRate)
  return index >= 0 ? index : 4 // Default to 44100 Hz
}

export class AacDemuxer extends Demuxer {
  private frames: AdtsFrame[] = []
  private currentFrameIndex = 0
  private sampleRate = 44100
  private channels = 2
  private profile: AacProfile = 'AAC-LC'

  get formatName(): string {
    return 'aac'
  }

  get mimeType(): string {
    return 'audio/aac'
  }

  async init(): Promise<void> {
    return this.initOnce(async () => {
      this._metadata = {}
      const size = await this.reader.getSize() ?? 0
      this.reader.position = 0
      const data = size ? await this.reader.readBytes(size) : null
      let found: ReturnType<typeof readAdtsFrames>
      try {
        found = data ? readAdtsFrames(data) : null!
      }
      catch {
        return
      }
      if (!found?.frames.length)
        return
      this._metadata = readTags(data!)

      const { header } = found
      this.sampleRate = AAC_SAMPLE_RATES[header.samplingFrequencyIndex] ?? 44100
      // Channel configuration 0 leaves the layout to the stream; two is the likeliest.
      this.channels = header.channelConfiguration || 2
      this.profile = AAC_PROFILES[header.profile] ?? 'AAC-LC'

      const frameDuration = SAMPLES_PER_FRAME / this.sampleRate
      let bytes = 0
      found.frames.forEach((frame, i) => {
        bytes += frame.length
        this.frames.push({ header: parseAdtsHeader(frame, 0)!, data: frame, offset: frame.byteOffset - data!.byteOffset, timestamp: i * frameDuration })
      })
      this._duration = this.frames.length * frameDuration

      const track: AudioTrack = {
        type: 'audio',
        id: 1,
        index: 0,
        codec: 'aac',
        sampleRate: this.sampleRate,
        channels: this.channels,
        bitrate: Math.round(bytes * 8 / this._duration),
        isDefault: true,
      }
      this._tracks = [track]
    })
  }

  async readPacket(trackId: number): Promise<EncodedPacket | null> {
    if (trackId !== 1 || this.currentFrameIndex >= this.frames.length) {
      return null
    }

    const frame = this.frames[this.currentFrameIndex]
    this.currentFrameIndex++

    return {
      data: frame.data,
      timestamp: frame.timestamp,
      duration: SAMPLES_PER_FRAME / this.sampleRate,
      isKeyframe: true,
      trackId: 1,
    }
  }

  async seek(timeInSeconds: number): Promise<void> {
    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i].timestamp >= timeInSeconds) {
        this.currentFrameIndex = Math.max(0, i - 1)
        return
      }
    }
    this.currentFrameIndex = this.frames.length
  }
}

export class AacMuxer extends Muxer {
  private packets: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private profile = 1 // AAC-LC

  get formatName(): string {
    return 'aac'
  }

  get mimeType(): string {
    return 'audio/aac'
  }

  protected onTrackAdded(track: { type: string, config: { sampleRate: number, channels: number } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
    }
  }

  protected async writeHeader(): Promise<void> {
    // ADTS doesn't have a file header
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    // Check if packet already has ADTS header
    if (packet.data[0] === 0xFF && (packet.data[1] & 0xF0) === 0xF0) {
      this.packets.push(packet.data)
    }
    else {
      // Add ADTS header to raw AAC frame
      const sampleRateIndex = getSampleRateIndex(this.sampleRate)
      const frameLength = 7 + packet.data.length
      const header = createAdtsHeader(this.profile, sampleRateIndex, this.channels, frameLength)

      const frame = new Uint8Array(frameLength)
      frame.set(header, 0)
      frame.set(packet.data, 7)

      this.packets.push(frame)
    }
  }

  protected async writeTrailer(): Promise<void> {
    // An ID3 tag first, as ffmpeg writes one and players and HLS read it.
    const tag = encodeId3v2(this.metadata)
    if (tag)
      await this.writer.writeBytes(tag)
    for (const packet of this.packets) {
      await this.writer.writeBytes(packet)
    }
  }
}

export class AacInputFormat extends InputFormat {
  get name(): string { return 'aac' }
  get mimeType(): string { return 'audio/aac' }
  get extensions(): string[] { return ['aac', 'adts'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    const size = await reader.getSize()
    if (!size)
      return false
    // Enough for the tags HLS and ffmpeg put first, and two frames after them.
    reader.position = 0
    const head = await reader.readBytes(Math.min(size, HEAD_LENGTH))
    if (!head)
      return false
    const tags = skipId3(head)
    if (tags + 16 > head.length && head.length < size) {
      reader.position = 0
      const longer = await reader.readBytes(Math.min(size, tags + HEAD_LENGTH))
      return longer ? isAdts(longer) : false
    }
    return isAdts(head)
  }

  createDemuxer(source: Source): Demuxer {
    return new AacDemuxer(source)
  }
}

export class AacOutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['aac'] }
  get name(): string { return 'aac' }
  get mimeType(): string { return 'audio/aac' }
  get extension(): string { return 'aac' }

  createMuxer(target: Target): Muxer {
    return new AacMuxer(target)
  }
}

export const AAC: AacInputFormat = new AacInputFormat()
export const AAC_OUTPUT: AacOutputFormat = new AacOutputFormat()

// Export types
export type { AdtsHeader, AdtsFrame, AacProfile }

// Export utilities
export { parseAdtsHeader, createAdtsHeader, getSampleRateIndex, AAC_SAMPLE_RATES, AAC_PROFILES }

// Decoding AAC to samples
export { AAC_FRAME_LENGTH, AacDecodeError, createAacDecoder } from './aac-decoder'
/** The inverse MDCT lives in @ts-audio/core now, since Vorbis needs the same one; re-exported here, where it was. */
export { imdct } from '@ts-audio/core'
export { AAC_CONFIG_SAMPLE_RATES, parseAacAudioSpecificConfig } from './aac-config'
export type { AacAudioSpecificConfig } from './aac-config'
