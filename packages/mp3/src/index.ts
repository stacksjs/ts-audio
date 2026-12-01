/**
 * MP3 codec package for ts-audio
 * Implements MPEG Audio Layer III demuxing/muxing with ID3 tag support
 */

import type { Source, Target, AudioTrack, EncodedPacket, AudioMetadata, ID3v1Tag, ID3v2Tag, ID3v2Frame, AudioCodec } from '@ts-audio/core'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader, PICTURE_TYPES } from '@ts-audio/core'
import { decodeId3Text, encodeId3v2, parseId3CommentFrame, parseId3PictureFrame, parseId3UserTextFrame } from './id3'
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

function parseID3v1(data: Uint8Array): ID3v1Tag | null {
  if (data.length < 128) return null

  const offset = data.length - 128
  if (data[offset] !== 0x54 || data[offset + 1] !== 0x41 || data[offset + 2] !== 0x47) {
    return null // "TAG" not found
  }

  const decoder = new TextDecoder('iso-8859-1' as 'utf-8')
  const trimNull = (s: string) => s.replace(/\0+$/, '').trim()

  const title = trimNull(decoder.decode(data.subarray(offset + 3, offset + 33)))
  const artist = trimNull(decoder.decode(data.subarray(offset + 33, offset + 63)))
  const album = trimNull(decoder.decode(data.subarray(offset + 63, offset + 93)))
  const year = trimNull(decoder.decode(data.subarray(offset + 93, offset + 97)))
  const comment = trimNull(decoder.decode(data.subarray(offset + 97, offset + 125)))

  // Check for ID3v1.1 (track number in comment field)
  let track: number | undefined
  if (data[offset + 125] === 0 && data[offset + 126] !== 0) {
    track = data[offset + 126]
  }

  const genre = data[offset + 127]

  return { title, artist, album, year, comment, track, genre }
}

function parseID3v2(data: Uint8Array): ID3v2Tag | null {
  if (data.length < 10) return null

  // Check "ID3" header
  if (data[0] !== 0x49 || data[1] !== 0x44 || data[2] !== 0x33) {
    return null
  }

  const major = data[3]
  const minor = data[4]
  const flags = data[5]

  // Syncsafe integer for size
  const size = ((data[6] & 0x7F) << 21)
    | ((data[7] & 0x7F) << 14)
    | ((data[8] & 0x7F) << 7)
    | (data[9] & 0x7F)

  if (10 + size > data.length) return null

  const frames: ID3v2Frame[] = []
  let pos = 10

  // Skip extended header if present
  if (flags & 0x40) {
    const extSize = ((data[pos] & 0x7F) << 21) |
                    ((data[pos + 1] & 0x7F) << 14) |
                    ((data[pos + 2] & 0x7F) << 7) |
                    (data[pos + 3] & 0x7F)
    pos += extSize
  }

  while (pos < 10 + size - 10) {
    // Frame ID (4 bytes for v2.3+, 3 bytes for v2.2)
    const frameIdLen = major >= 3 ? 4 : 3
    const frameId = String.fromCharCode(...data.subarray(pos, pos + frameIdLen))

    if (frameId[0] === '\0') break // Padding

    pos += frameIdLen

    // Frame size
    let frameSize: number
    if (major >= 4) {
      // Syncsafe integer
      frameSize = ((data[pos] & 0x7F) << 21) |
                  ((data[pos + 1] & 0x7F) << 14) |
                  ((data[pos + 2] & 0x7F) << 7) |
                  (data[pos + 3] & 0x7F)
      pos += 4
    }
    else if (major === 3) {
      frameSize = (data[pos] << 24) | (data[pos + 1] << 16) | (data[pos + 2] << 8) | data[pos + 3]
      pos += 4
    }
    else {
      frameSize = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2]
      pos += 3
    }

    // Frame flags (2 bytes for v2.3+)
    let frameFlags = 0
    if (major >= 3) {
      frameFlags = (data[pos] << 8) | data[pos + 1]
      pos += 2
    }

    if (frameSize <= 0 || pos + frameSize > 10 + size) break

    const frameData = data.subarray(pos, pos + frameSize)
    frames.push({ id: frameId, data: frameData, flags: frameFlags })

    pos += frameSize
  }

  return { version: { major, minor }, flags, frames }
}

function id3v2FrameToString(frame: ID3v2Frame): string {
  const data = frame.data
  if (data.length === 0) return ''
  return decodeId3Text(data.subarray(1), data[0]).replace(/\0+$/, '')
}


function convertID3ToMetadata(id3v1: ID3v1Tag | null, id3v2: ID3v2Tag | null): AudioMetadata {
  const metadata: AudioMetadata = {}

  // Process ID3v2 first (higher priority)
  if (id3v2) {
    for (const frame of id3v2.frames) {
      const value = id3v2FrameToString(frame)
      switch (frame.id) {
        case 'TIT2':
        case 'TT2':
          metadata.title = value
          break
        case 'TPE1':
        case 'TP1':
          metadata.artist = value
          break
        case 'TALB':
        case 'TAL':
          metadata.album = value
          break
        case 'TPE2':
        case 'TP2':
          metadata.albumArtist = value
          break
        case 'TCOM':
        case 'TCM':
          metadata.composer = value
          break
        case 'TCON':
        case 'TCO':
          metadata.genre = value
          break
        case 'TYER':
        case 'TYE':
        case 'TDRC': {
          const year = Number.parseInt(value, 10)
          if (!Number.isNaN(year))
            metadata.year = year
          // v2.4's recording time is a full timestamp; keep it.
          if (frame.id === 'TDRC' && value.length > 4)
            metadata.date = value
          break
        }
        case 'TRCK':
        case 'TRK': {
          const [trackNum, trackTotal] = value.split('/')
          metadata.trackNumber = Number.parseInt(trackNum, 10)
          if (trackTotal)
            metadata.trackTotal = Number.parseInt(trackTotal, 10)
          break
        }
        case 'TPOS':
        case 'TPA': {
          const [discNum, discTotal] = value.split('/')
          metadata.discNumber = Number.parseInt(discNum, 10)
          if (discTotal)
            metadata.discTotal = Number.parseInt(discTotal, 10)
          break
        }
        case 'COMM':
        case 'COM':
          // Several comments may sit side by side; the one with no
          // description is the comment proper.
          {
            const comment = parseId3CommentFrame(frame.data)
            if (comment.description === '' || metadata.comment === undefined)
              metadata.comment = comment.text
          }
          break
        case 'USLT':
        case 'ULT':
          metadata.lyrics = parseId3CommentFrame(frame.data).text
          break
        case 'TXXX':
        case 'TXX': {
          const { description, value: text } = parseId3UserTextFrame(frame.data)
          const name = description.toUpperCase()
          const number = Number.parseFloat(text.replace(/ dB$/i, ''))
          if (name.startsWith('REPLAYGAIN_') && !Number.isNaN(number)) {
            metadata.replayGain ??= {}
            if (name === 'REPLAYGAIN_TRACK_GAIN') metadata.replayGain.trackGain = number
            else if (name === 'REPLAYGAIN_TRACK_PEAK') metadata.replayGain.trackPeak = number
            else if (name === 'REPLAYGAIN_ALBUM_GAIN') metadata.replayGain.albumGain = number
            else if (name === 'REPLAYGAIN_ALBUM_PEAK') metadata.replayGain.albumPeak = number
          }
          else if (description !== '') {
            metadata.custom ??= {}
            metadata.custom[description] = text
          }
          break
        }
        case 'TSSE':
        case 'TSS':
          metadata.encoder = value
          break
        case 'TCOP':
        case 'TCR':
          metadata.copyright = value
          break
        case 'TENC':
        case 'TEN':
          metadata.encodedBy = value
          break
        case 'TBPM':
        case 'TBP': {
          const bpm = Number.parseInt(value, 10)
          if (!Number.isNaN(bpm))
            metadata.bpm = bpm
          break
        }
        case 'TSRC':
          metadata.isrc = value
          break
        case 'APIC':
        case 'PIC': {
          const picture = parseId3PictureFrame(frame.data, frame.id === 'PIC')
          if (picture && picture.data.length > 0) {
            metadata.coverArt ??= []
            metadata.coverArt.push({
              data: picture.data,
              mimeType: picture.mimeType,
              description: picture.description || PICTURE_TYPES[picture.type] || 'Unknown',
            })
          }
          break
        }
      }
    }
  }

  // Fill in from ID3v1 if missing
  if (id3v1) {
    if (!metadata.title && id3v1.title) metadata.title = id3v1.title
    if (!metadata.artist && id3v1.artist) metadata.artist = id3v1.artist
    if (!metadata.album && id3v1.album) metadata.album = id3v1.album
    if (!metadata.year && id3v1.year) metadata.year = Number.parseInt(id3v1.year, 10)
    if (!metadata.comment && id3v1.comment) metadata.comment = id3v1.comment
    if (!metadata.trackNumber && id3v1.track) metadata.trackNumber = id3v1.track
  }

  return metadata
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
          this.id3v2 = parseID3v2(id3Data)
          this.audioDataStart = 10 + tagSize
        }
      }

      // Check for ID3v1 at end
      if (fileSize >= 128) {
        this.reader.position = fileSize - 128
        const tailData = await this.reader.readBytes(128)
        if (tailData && tailData[0] === 0x54 && tailData[1] === 0x41 && tailData[2] === 0x47) {
          this.id3v1 = parseID3v1(tailData)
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

      this._metadata = convertID3ToMetadata(this.id3v1, this.id3v2)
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
export { encodeId3v2 } from './id3'
export type { DecodeMp3Options, StreamInfo } from './mp3-audio'
