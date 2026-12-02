/**
 * MP3 codec package for ts-audio
 * Implements MPEG Audio Layer III demuxing/muxing with ID3 tag support
 */

import type { Source, Target, AudioTrack, EncodedPacket, ID3v1Tag, ID3v2Tag, ID3v2Frame, AudioCodec } from '@ts-audio/core'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader, encodeId3v2, id3ToMetadata, parseId3v1, parseId3v2 } from '@ts-audio/core'
import type { StreamInfo } from './mp3-audio'
import { DECODER_DELAY, isMp3, makeMp3InfoFrame, mp3Trim, readMp3Frames } from './mp3-audio'

/** What canRead looks at past the tags: room to find two frames after padding. */
const HEAD_LENGTH = 64 * 1024

// MPEG Audio version
const MPEG_VERSIONS = ['MPEG2.5', null, 'MPEG2', 'MPEG1'] as const
type MpegVersion = 'MPEG1' | 'MPEG2' | 'MPEG2.5'

// MPEG Audio layer
const LAYERS = [null, 'Layer3', 'Layer2', 'Layer1'] as const
type Layer = 'Layer1' | 'Layer2' | 'Layer3'

// Bitrate lookup tables (in kbps)
const BITRATES: Record<string, (number | null)[]> = {
  'MPEG1-Layer1': [null, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, null],
  'MPEG1-Layer2': [null, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, null],
  'MPEG1-Layer3': [null, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, null],
  'MPEG2-Layer1': [null, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, null],
  'MPEG2-Layer2': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
  'MPEG2-Layer3': [null, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, null],
}

// Sample rate lookup table (in Hz)
const SAMPLE_RATES: Record<MpegVersion, (number | null)[]> = {
  'MPEG1': [44100, 48000, 32000, null],
  'MPEG2': [22050, 24000, 16000, null],
  'MPEG2.5': [11025, 12000, 8000, null],
}

// Samples per frame
const SAMPLES_PER_FRAME: Record<string, number> = {
  'MPEG1-Layer1': 384,
  'MPEG1-Layer2': 1152,
  'MPEG1-Layer3': 1152,
  'MPEG2-Layer1': 384,
  'MPEG2-Layer2': 1152,
  'MPEG2-Layer3': 576,
  'MPEG2.5-Layer1': 384,
  'MPEG2.5-Layer2': 1152,
  'MPEG2.5-Layer3': 576,
}

// Channel modes
const CHANNEL_MODES = ['Stereo', 'Joint Stereo', 'Dual Channel', 'Mono'] as const
type ChannelMode = typeof CHANNEL_MODES[number]

interface Mp3FrameHeader {
  version: MpegVersion
  layer: Layer
  hasCrc: boolean
  bitrate: number
  sampleRate: number
  padding: boolean
  channelMode: ChannelMode
  channels: number
  samplesPerFrame: number
  frameSize: number
}

interface Mp3Frame {
  header: Mp3FrameHeader
  data: Uint8Array
  offset: number
  timestamp: number
}

function parseFrameHeader(data: Uint8Array, offset: number): Mp3FrameHeader | null {
  if (offset + 4 > data.length) return null

  const h0 = data[offset]
  const h1 = data[offset + 1]
  const h2 = data[offset + 2]
  const h3 = data[offset + 3]

  // Check sync bits (11 bits)
  if (h0 !== 0xFF || (h1 & 0xE0) !== 0xE0) return null

  const versionBits = (h1 >> 3) & 0x03
  const layerBits = (h1 >> 1) & 0x03
  const protectionBit = h1 & 0x01
  const bitrateBits = (h2 >> 4) & 0x0F
  const sampleRateBits = (h2 >> 2) & 0x03
  const paddingBit = (h2 >> 1) & 0x01
  const channelModeBits = (h3 >> 6) & 0x03

  const version = MPEG_VERSIONS[versionBits]
  const layer = LAYERS[layerBits]

  if (!version || !layer) return null

  const bitrateKey = version === 'MPEG2.5' ? `MPEG2-${layer}` : `${version}-${layer}`
  const bitrate = BITRATES[bitrateKey]?.[bitrateBits]
  const sampleRate = SAMPLE_RATES[version]?.[sampleRateBits]

  if (!bitrate || !sampleRate) return null

  const samplesPerFrame = SAMPLES_PER_FRAME[`${version}-${layer}`] ?? 1152
  const channelMode = CHANNEL_MODES[channelModeBits]
  const channels = channelMode === 'Mono' ? 1 : 2

  // Calculate frame size
  let frameSize: number
  if (layer === 'Layer1') {
    frameSize = Math.floor((12 * bitrate * 1000 / sampleRate + (paddingBit ? 1 : 0)) * 4)
  }
  else {
    const slotSize = layer === 'Layer3' && version !== 'MPEG1' ? 72 : 144
    frameSize = Math.floor(slotSize * bitrate * 1000 / sampleRate + (paddingBit ? 1 : 0))
  }

  return {
    version,
    layer,
    hasCrc: protectionBit === 0,
    bitrate: bitrate * 1000,
    sampleRate,
    padding: paddingBit === 1,
    channelMode,
    channels,
    samplesPerFrame,
    frameSize,
  }
}

export class Mp3Demuxer extends Demuxer {
  private frames: Mp3Frame[] = []
  private id3v1: ID3v1Tag | null = null
  private id3v2: ID3v2Tag | null = null
  private audioDataStart = 0
  private audioDataEnd = 0
  private currentFrameIndex = 0

  get formatName(): string {
    return 'mp3'
  }

  get mimeType(): string {
    return 'audio/mpeg'
  }

  async init(): Promise<void> {
    return this.initOnce(async () => {

      // Read enough data for headers and scanning
      const fileSize = await this.reader.getSize() ?? 0
      this.audioDataEnd = fileSize

      // Check for ID3v2 at start
      this.reader.position = 0
      const headerData = await this.reader.readBytes(10)
      if (headerData && headerData[0] === 0x49 && headerData[1] === 0x44 && headerData[2] === 0x33) {
        const tagSize = ((headerData[6] & 0x7F) << 21) |
                        ((headerData[7] & 0x7F) << 14) |
                        ((headerData[8] & 0x7F) << 7) |
                        (headerData[9] & 0x7F)

        this.reader.position = 0
        const id3Data = await this.reader.readBytes(10 + tagSize)
        if (id3Data) {
          this.id3v2 = parseId3v2(id3Data)
          this.audioDataStart = 10 + tagSize
        }
      }

      // Check for ID3v1 at end
      if (fileSize >= 128) {
        this.reader.position = fileSize - 128
        const tailData = await this.reader.readBytes(128)
        if (tailData && tailData[0] === 0x54 && tailData[1] === 0x41 && tailData[2] === 0x47) {
          this.id3v1 = parseId3v1(tailData)
          this.audioDataEnd = fileSize - 128
        }
      }

      const info = await this.scanFrames()

      // Build track info
      if (this.frames.length > 0) {
        const firstFrame = this.frames[0]
        const { sampleRate, samplesPerFrame } = firstFrame.header
        // The samples the decoder gives, so the duration is what plays: the
        // filterbank's delay and, from LAME's tag, the encoder's delay and padding left out.
        const { skip, length } = mp3Trim(info, this.frames.length * samplesPerFrame)
        const bytes = this.frames.reduce((n, frame) => n + frame.data.length, 0)
        const constant = this.frames.every(frame => frame.header.bitrate === firstFrame.header.bitrate)

        const track: AudioTrack = {
          type: 'audio',
          id: 1,
          index: 0,
          codec: 'mp3',
          sampleRate,
          channels: firstFrame.header.channels,
          // A VBR stream's first frame says nothing of the rest.
          bitrate: constant ? firstFrame.header.bitrate : Math.round(bytes * 8 * sampleRate / (this.frames.length * samplesPerFrame)),
          isDefault: true,
          trimStart: skip / sampleRate,
          trimmedDuration: length / sampleRate,
        }

        this._tracks = [track]
        this._duration = length / sampleRate
      }

      this._metadata = id3ToMetadata(this.id3v1, this.id3v2)
    })
  }

  /**
   * The frames between the tags, found as the decoder finds them -- each one
   * confirmed by the next, so bytes that only look like a header are passed
   * over -- and without the Xing, Info or VBRI frame, which is not sound.
   * Returns what that frame says.
   */
  private async scanFrames(): Promise<StreamInfo | null> {
    this.reader.position = this.audioDataStart
    const data = await this.reader.readBytes(this.audioDataEnd - this.audioDataStart)
    if (!data)
      return null
    let found: ReturnType<typeof readMp3Frames>
    try {
      found = readMp3Frames(data)
    }
    catch {
      return null
    }
    let timestamp = 0
    for (const frameData of found.frames) {
      const header = parseFrameHeader(frameData, 0)
      if (!header)
        continue
      this.frames.push({
        header,
        data: frameData,
        offset: this.audioDataStart + frameData.byteOffset - data.byteOffset,
        timestamp,
      })
      timestamp += header.samplesPerFrame / header.sampleRate
    }
    return found.info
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
      duration: frame.header.samplesPerFrame / frame.header.sampleRate,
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

export class Mp3Muxer extends Muxer {
  private packets: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private bitrate = 128000

  get formatName(): string {
    return 'mp3'
  }

  get mimeType(): string {
    return 'audio/mpeg'
  }

  protected onTrackAdded(track: { type: string, config: { sampleRate: number, channels: number, bitrate?: number } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.bitrate = track.config.bitrate ?? 128000
    }
  }

  protected async writeHeader(): Promise<void> {
    // The ID3v2 tag is written with the frames, once the tags are final.
  }

  /**
   * LAME's delay and padding for the track's trim, when it has one beyond
   * the filterbank's delay that every decoder drops anyway.
   */
  private gapless(): { delay: number, padding: number } | undefined {
    const config = this.tracks[0]?.config
    const header = this.packets.length ? parseFrameHeader(this.packets[0], 0) : null
    if (!header || config?.trimStart === undefined || config.trimmedDuration === undefined)
      return undefined
    const rate = header.sampleRate
    const total = this.packets.length * header.samplesPerFrame
    const delay = Math.round(config.trimStart * rate) - DECODER_DELAY
    const padding = total - delay - Math.round(config.trimmedDuration * rate)
    if (delay === 0 && padding <= DECODER_DELAY)
      return undefined
    return { delay, padding }
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.packets.push(packet.data)
  }

  protected async writeTrailer(): Promise<void> {
    // The tag goes first, where players look for it.
    const tag = encodeId3v2(this.metadata)
    if (tag)
      await this.writer.writeBytes(tag)
    const info = makeMp3InfoFrame(this.packets, this.gapless())
    if (info)
      await this.writer.writeBytes(info)
    for (const packet of this.packets) {
      await this.writer.writeBytes(packet)
    }
  }
}

export class Mp3InputFormat extends InputFormat {
  get name(): string { return 'mp3' }
  get mimeType(): string { return 'audio/mpeg' }
  get extensions(): string[] { return ['mp3'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    const size = await reader.getSize()
    if (!size)
      return false
    reader.position = 0
    const head = await reader.readBytes(Math.min(size, 10))
    if (!head)
      return false
    // An ID3 tag says nothing of what follows it: ADTS comes after one too.
    let tags = 0
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33)
      tags = 10 + (((head[6] & 0x7F) << 21) | ((head[7] & 0x7F) << 14) | ((head[8] & 0x7F) << 7) | (head[9] & 0x7F)) + (head[5] & 0x10 ? 10 : 0)
    else if (head[0] !== 0xFF)
      return false
    reader.position = 0
    const data = await reader.readBytes(Math.min(size, tags + HEAD_LENGTH))
    return data ? isMp3(data) : false
  }

  createDemuxer(source: Source): Demuxer {
    return new Mp3Demuxer(source)
  }
}

export class Mp3OutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['mp3'] }
  get name(): string { return 'mp3' }
  get mimeType(): string { return 'audio/mpeg' }
  get extension(): string { return 'mp3' }

  createMuxer(target: Target): Muxer {
    return new Mp3Muxer(target)
  }
}

export const MP3: Mp3InputFormat = new Mp3InputFormat()
export const MP3_OUTPUT: Mp3OutputFormat = new Mp3OutputFormat()

// Re-export types
export type { Mp3FrameHeader, Mp3Frame, ID3v1Tag, ID3v2Tag, ID3v2Frame }

// Decoding MP3 to samples
export { Mp3DecodeError, Mp3Decoder, mp3SideInfoLength, parseMp3Header } from './mp3-decoder'
/** The decoder's view of a frame header: numeric version and layer, `frameLength` and `samples`, as `parseMp3Header` reads them. The demuxer's `Mp3FrameHeader` above describes the same bytes for a reader rather than a decoder. */
export type { Mp3FrameHeader as Mp3DecoderFrameHeader } from './mp3-decoder'
export { createMp3Decoder, decodeMp3File, isMp3, makeMp3InfoFrame, mp3Trim, readMp3Frames } from './mp3-audio'
/** ID3 lives in @ts-audio/core now, since ADTS carries it too; re-exported here, where it was. */
export { encodeId3v2 } from '@ts-audio/core'
export type { DecodeMp3Options, StreamInfo } from './mp3-audio'
