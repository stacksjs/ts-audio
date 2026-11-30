/**
 * FLAC codec package for ts-audio
 * Implements FLAC format demuxing/muxing with metadata support
 */

import type { Source, Target, AudioTrack, EncodedPacket, AudioMetadata, FlacStreamInfo, FlacPicture, VorbisComment, AudioCodec } from '@ts-audio/core'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader } from '@ts-audio/core'
import { parseFlacFrameHeader, parseFlacStreamInfo } from './flac-decoder'
import { readFlacFrames, streamInfoFromDescription } from './flac-audio'
import { flacMetadataSection } from './flac-tags'

// FLAC magic number
const FLAC_MAGIC = 0x664C6143 // "fLaC"

// Metadata block types
const BLOCK_STREAMINFO = 0
const BLOCK_PADDING = 1
const BLOCK_APPLICATION = 2
const BLOCK_SEEKTABLE = 3
const BLOCK_VORBIS_COMMENT = 4
const BLOCK_CUESHEET = 5
const BLOCK_PICTURE = 6

// Picture types
const PICTURE_TYPES = [
  'Other', 'File icon', 'Other file icon', 'Front cover', 'Back cover',
  'Leaflet', 'Media', 'Lead artist', 'Artist', 'Conductor', 'Band/Orchestra',
  'Composer', 'Lyricist', 'Recording Location', 'During recording', 'During performance',
  'Movie/video screen capture', 'A bright coloured fish', 'Illustration', 'Band/artist logotype',
  'Publisher/Studio logotype',
] as const

interface MetadataBlock {
  type: number
  isLast: boolean
  length: number
  data: Uint8Array
  offset: number
}

interface FlacFrame {
  data: Uint8Array
  offset: number
  blockSize: number
  sampleNumber: bigint
  timestamp: number
}

/** The STREAMINFO block; the decoder module owns the parse so there is one of it. */
function parseStreamInfo(data: Uint8Array): FlacStreamInfo {
  return parseFlacStreamInfo(data)
}

function parseVorbisComment(data: Uint8Array): VorbisComment {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let pos = 0

  // Vendor string
  const vendorLength = view.getUint32(pos, true)
  pos += 4
  const vendor = new TextDecoder().decode(data.subarray(pos, pos + vendorLength))
  pos += vendorLength

  // Comment count
  const commentCount = view.getUint32(pos, true)
  pos += 4

  const comments: Record<string, string[]> = {}

  for (let i = 0; i < commentCount; i++) {
    const length = view.getUint32(pos, true)
    pos += 4
    const comment = new TextDecoder().decode(data.subarray(pos, pos + length))
    pos += length

    const eqIndex = comment.indexOf('=')
    if (eqIndex > 0) {
      const key = comment.substring(0, eqIndex).toUpperCase()
      const value = comment.substring(eqIndex + 1)
      if (!comments[key]) comments[key] = []
      comments[key].push(value)
    }
  }

  return { vendor, comments }
}

function parsePicture(data: Uint8Array): FlacPicture {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let pos = 0

  const type = view.getUint32(pos, false)
  pos += 4

  const mimeLength = view.getUint32(pos, false)
  pos += 4
  const mimeType = new TextDecoder().decode(data.subarray(pos, pos + mimeLength))
  pos += mimeLength

  const descLength = view.getUint32(pos, false)
  pos += 4
  const description = new TextDecoder().decode(data.subarray(pos, pos + descLength))
  pos += descLength

  const width = view.getUint32(pos, false)
  pos += 4
  const height = view.getUint32(pos, false)
  pos += 4
  const colorDepth = view.getUint32(pos, false)
  pos += 4
  const colorCount = view.getUint32(pos, false)
  pos += 4

  const pictureLength = view.getUint32(pos, false)
  pos += 4
  const pictureData = data.subarray(pos, pos + pictureLength)

  return {
    type,
    mimeType,
    description,
    width,
    height,
    colorDepth,
    colorCount,
    data: pictureData,
  }
}

function vorbisCommentToMetadata(vc: VorbisComment): AudioMetadata {
  const metadata: AudioMetadata = {}
  const get = (key: string) => vc.comments[key]?.[0]

  if (get('TITLE')) metadata.title = get('TITLE')
  if (get('ARTIST')) metadata.artist = get('ARTIST')
  if (get('ALBUM')) metadata.album = get('ALBUM')
  if (get('ALBUMARTIST')) metadata.albumArtist = get('ALBUMARTIST')
  if (get('COMPOSER')) metadata.composer = get('COMPOSER')
  if (get('GENRE')) metadata.genre = get('GENRE')
  if (get('DATE')) {
    const year = Number.parseInt(get('DATE')!.substring(0, 4), 10)
    if (!Number.isNaN(year)) metadata.year = year
    metadata.date = get('DATE')
  }
  if (get('TRACKNUMBER')) {
    metadata.trackNumber = Number.parseInt(get('TRACKNUMBER')!, 10)
  }
  if (get('TRACKTOTAL') || get('TOTALTRACKS')) {
    metadata.trackTotal = Number.parseInt(get('TRACKTOTAL') ?? get('TOTALTRACKS')!, 10)
  }
  if (get('DISCNUMBER')) {
    metadata.discNumber = Number.parseInt(get('DISCNUMBER')!, 10)
  }
  if (get('DISCTOTAL') || get('TOTALDISCS')) {
    metadata.discTotal = Number.parseInt(get('DISCTOTAL') ?? get('TOTALDISCS')!, 10)
  }
  if (get('COMMENT') || get('DESCRIPTION')) {
    metadata.comment = get('COMMENT') ?? get('DESCRIPTION')
  }
  if (get('COPYRIGHT')) metadata.copyright = get('COPYRIGHT')
  if (get('ENCODEDBY')) metadata.encodedBy = get('ENCODEDBY')
  if (get('ENCODER')) metadata.encoder = get('ENCODER')
  if (get('ISRC')) metadata.isrc = get('ISRC')
  if (get('BPM')) {
    const bpm = Number.parseInt(get('BPM')!, 10)
    if (!Number.isNaN(bpm)) metadata.bpm = bpm
  }
  if (get('LYRICS') || get('UNSYNCEDLYRICS')) {
    metadata.lyrics = get('LYRICS') ?? get('UNSYNCEDLYRICS')
  }

  // Replay gain
  if (get('REPLAYGAIN_TRACK_GAIN') || get('REPLAYGAIN_ALBUM_GAIN')) {
    metadata.replayGain = {}
    if (get('REPLAYGAIN_TRACK_GAIN')) {
      metadata.replayGain.trackGain = Number.parseFloat(get('REPLAYGAIN_TRACK_GAIN')!.replace(' dB', ''))
    }
    if (get('REPLAYGAIN_TRACK_PEAK')) {
      metadata.replayGain.trackPeak = Number.parseFloat(get('REPLAYGAIN_TRACK_PEAK')!)
    }
    if (get('REPLAYGAIN_ALBUM_GAIN')) {
      metadata.replayGain.albumGain = Number.parseFloat(get('REPLAYGAIN_ALBUM_GAIN')!.replace(' dB', ''))
    }
    if (get('REPLAYGAIN_ALBUM_PEAK')) {
      metadata.replayGain.albumPeak = Number.parseFloat(get('REPLAYGAIN_ALBUM_PEAK')!)
    }
  }

  // Anything else is kept rather than dropped, so a copy carries it across.
  for (const [key, values] of Object.entries(vc.comments)) {
    if (KNOWN_COMMENTS.has(key) || values.length === 0)
      continue
    metadata.custom ??= {}
    metadata.custom[key] = values[0]
  }

  return metadata
}

/** The comment names vorbisCommentToMetadata maps to fields of its own. */
const KNOWN_COMMENTS = new Set([
  'TITLE', 'ARTIST', 'ALBUM', 'ALBUMARTIST', 'COMPOSER', 'GENRE', 'DATE',
  'TRACKNUMBER', 'TRACKTOTAL', 'TOTALTRACKS', 'DISCNUMBER', 'DISCTOTAL', 'TOTALDISCS',
  'COMMENT', 'DESCRIPTION', 'COPYRIGHT', 'ENCODEDBY', 'ENCODER', 'ISRC', 'BPM',
  'LYRICS', 'UNSYNCEDLYRICS', 'REPLAYGAIN_TRACK_GAIN', 'REPLAYGAIN_TRACK_PEAK',
  'REPLAYGAIN_ALBUM_GAIN', 'REPLAYGAIN_ALBUM_PEAK',
])

export class FlacDemuxer extends Demuxer {
  private streamInfo: FlacStreamInfo | null = null
  private streamInfoBlock: Uint8Array | null = null
  private vorbisComment: VorbisComment | null = null
  private pictures: FlacPicture[] = []
  private frames: FlacFrame[] = []
  private audioDataStart = 0
  private currentFrameIndex = 0

  get formatName(): string {
    return 'flac'
  }

  get mimeType(): string {
    return 'audio/flac'
  }

  async init(): Promise<void> {
    return this.initOnce(async () => {

      this.reader.position = 0

      // Read FLAC magic
      const magic = await this.reader.readU32BE()
      if (magic !== FLAC_MAGIC) {
        throw new Error('Invalid FLAC file: missing fLaC header')
      }

      // Parse metadata blocks
      let isLast = false
      while (!isLast) {
        const header = await this.reader.readU8()
        if (header === null) break

        isLast = (header & 0x80) !== 0
        const blockType = header & 0x7F
        const length = await this.reader.readU24BE()
        if (length === null) break

        const offset = this.reader.position
        const data = await this.reader.readBytes(length)
        if (!data) break

        const block: MetadataBlock = {
          type: blockType,
          isLast,
          length,
          data,
          offset,
        }

        this.processMetadataBlock(block)
      }

      this.audioDataStart = this.reader.position

      if (!this.streamInfo) {
        throw new Error('Invalid FLAC file: missing STREAMINFO block')
      }

      // Scan frames
      await this.scanFrames()

      // Build track
      const track: AudioTrack = {
        type: 'audio',
        id: 1,
        index: 0,
        codec: 'flac',
        sampleRate: this.streamInfo.sampleRate,
        channels: this.streamInfo.channels,
        bitDepth: this.streamInfo.bitsPerSample,
        // A FLAC decoder is configured from STREAMINFO, so hand it over as the
        // track's description, as Matroska and MP4 do for their FLAC tracks.
        codecDescription: this.streamInfoBlock ?? undefined,
        isDefault: true,
      }

      this._tracks = [track]
      this._duration = Number(this.streamInfo.totalSamples) / this.streamInfo.sampleRate

      // Build metadata
      const metadata = this.vorbisComment ? vorbisCommentToMetadata(this.vorbisComment) : {}

      if (this.pictures.length > 0) {
        metadata.coverArt = this.pictures.map(pic => ({
          data: pic.data,
          mimeType: pic.mimeType,
          description: pic.description || PICTURE_TYPES[pic.type] || 'Unknown',
        }))
      }

      this._metadata = metadata
    })
  }

  private processMetadataBlock(block: MetadataBlock): void {
    switch (block.type) {
      case BLOCK_STREAMINFO:
        this.streamInfo = parseStreamInfo(block.data)
        this.streamInfoBlock = block.data
        break
      case BLOCK_VORBIS_COMMENT:
        this.vorbisComment = parseVorbisComment(block.data)
        break
      case BLOCK_PICTURE:
        this.pictures.push(parsePicture(block.data))
        break
    }
  }

  private async scanFrames(): Promise<void> {
    if (!this.streamInfo) return

    const fileSize = await this.reader.getSize() ?? 0
    const length = fileSize - this.audioDataStart
    if (length <= 0) return

    this.reader.position = this.audioDataStart
    const audio = await this.reader.readBytes(length)
    if (!audio) return

    // A FLAC frame states no length, so each one runs to the next header that
    // passes its CRC-8. Checking that CRC is what stops a 0x3FFE inside
    // residual data from being read as the start of a frame.
    let sampleNumber = 0n
    for (const data of readFlacFrames(audio, 0)) {
      const header = parseFlacFrameHeader(data, 0)
      if (!header) continue
      this.frames.push({
        data,
        offset: this.audioDataStart + (data.byteOffset - audio.byteOffset),
        blockSize: header.blockSize,
        sampleNumber,
        timestamp: Number(sampleNumber) / this.streamInfo.sampleRate,
      })
      sampleNumber += BigInt(header.blockSize)
    }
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
      duration: frame.blockSize / (this.streamInfo?.sampleRate ?? 44100),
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

export class FlacMuxer extends Muxer {
  private packets: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private bitsPerSample = 16
  /** The source's STREAMINFO, when the track carried one, for its MD5. */
  private sourceInfo: FlacStreamInfo | null = null

  get formatName(): string {
    return 'flac'
  }

  get mimeType(): string {
    return 'audio/flac'
  }

  protected onTrackAdded(track: { type: string, config: { sampleRate: number, channels: number, bitDepth?: number, codecDescription?: Uint8Array } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.bitsPerSample = track.config.bitDepth ?? 16
      const description = track.config.codecDescription
      try {
        this.sourceInfo = description?.length ? streamInfoFromDescription(description) : null
      }
      catch {
        this.sourceInfo = null
      }
    }
  }

  protected async writeHeader(): Promise<void> {
    // Everything ahead of the frames -- magic, STREAMINFO, tags -- is written
    // at the end, once the totals are counted and the tags are final.
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.packets.push(packet.data)
  }

  protected async writeTrailer(): Promise<void> {
    // Every frame states its own block size, so the totals are counted rather
    // than guessed. Assuming 4096 per frame made the length wrong whenever the
    // last frame was short -- which is nearly always -- and libFLAC refused the
    // result: "decoded number of samples is smaller than the total number of
    // samples set in the STREAMINFO".
    let totalSamples = 0
    let minBlock = Number.POSITIVE_INFINITY
    let maxBlock = 0
    let minFrame = Number.POSITIVE_INFINITY
    let maxFrame = 0
    this.packets.forEach((packet, index) => {
      const header = parseFlacFrameHeader(packet, 0)
      if (!header)
        throw new Error(`FLAC packet ${index} is not a FLAC frame`)
      totalSamples += header.blockSize
      // STREAMINFO's minimum leaves out the last block, which may be short.
      if (index < this.packets.length - 1)
        minBlock = Math.min(minBlock, header.blockSize)
      maxBlock = Math.max(maxBlock, header.blockSize)
      minFrame = Math.min(minFrame, packet.length)
      maxFrame = Math.max(maxFrame, packet.length)
    })
    if (!Number.isFinite(minBlock))
      minBlock = maxBlock
    if (!Number.isFinite(minFrame))
      minFrame = 0

    const streamInfo = new Uint8Array(34)
    const view = new DataView(streamInfo.buffer)
    view.setUint16(0, Math.max(16, minBlock), false)
    view.setUint16(2, Math.max(16, maxBlock), false)
    const writeU24 = (at: number, value: number): void => {
      streamInfo[at] = (value >> 16) & 0xFF
      streamInfo[at + 1] = (value >> 8) & 0xFF
      streamInfo[at + 2] = value & 0xFF
    }
    writeU24(4, minFrame)
    writeU24(7, maxFrame)

    // Sample rate (20 bits), channels (3 bits), bits per sample (5 bits), total samples (36 bits)
    streamInfo[10] = (this.sampleRate >> 12) & 0xFF
    streamInfo[11] = (this.sampleRate >> 4) & 0xFF
    streamInfo[12] = ((this.sampleRate & 0x0F) << 4) | ((this.channels - 1) << 1) | ((this.bitsPerSample - 1) >> 4)
    streamInfo[13] = (((this.bitsPerSample - 1) & 0x0F) << 4) | (Math.floor(totalSamples / 2 ** 32) & 0x0F)
    view.setUint32(14, totalSamples >>> 0, false)

    // These packets are copied, not decoded, so the MD5 cannot be worked out
    // here. The source's still holds when every one of its frames came through
    // -- the audio is then the same samples -- and a conversion trims whole
    // frames, so a matching total means nothing was dropped. Otherwise it stays
    // zero, which the format reads as "not computed".
    const source = this.sourceInfo
    if (source
      && Number(source.totalSamples) === totalSamples
      && source.sampleRate === this.sampleRate
      && source.channels === this.channels
      && source.bitsPerSample === this.bitsPerSample) {
      streamInfo.set(source.md5, 18)
    }

    await this.writer.writeBytes(flacMetadataSection(streamInfo, this.metadata))

    for (const packet of this.packets) {
      await this.writer.writeBytes(packet)
    }
  }
}

export class FlacInputFormat extends InputFormat {
  get name(): string { return 'flac' }
  get mimeType(): string { return 'audio/flac' }
  get extensions(): string[] { return ['flac'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    reader.position = 0
    const magic = await reader.readU32BE()
    return magic === FLAC_MAGIC
  }

  createDemuxer(source: Source): Demuxer {
    return new FlacDemuxer(source)
  }
}

export class FlacOutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['flac'] }
  get name(): string { return 'flac' }
  get mimeType(): string { return 'audio/flac' }
  get extension(): string { return 'flac' }

  createMuxer(target: Target): Muxer {
    return new FlacMuxer(target)
  }
}

export const FLAC: FlacInputFormat = new FlacInputFormat()
export const FLAC_OUTPUT: FlacOutputFormat = new FlacOutputFormat()

// Export types and utilities
export type { MetadataBlock, FlacFrame }
export { parseStreamInfo, parseVorbisComment, parsePicture, vorbisCommentToMetadata }
export { BLOCK_STREAMINFO, BLOCK_PADDING, BLOCK_APPLICATION, BLOCK_SEEKTABLE, BLOCK_VORBIS_COMMENT, BLOCK_CUESHEET, BLOCK_PICTURE }

// Decoding FLAC to samples
export { FlacDecodeError, FlacDecoder, flacMd5Bytes, flacSamplesToFloat, parseFlacFrameHeader, parseFlacStreamInfo } from './flac-decoder'
export type { FlacDecodedFrame, FlacFrameHeader, FlacStreamShape } from './flac-decoder'
export { createFlacDecoder, decodeFlacFile, isFlac, readFlacFrames, readFlacMetadata, streamInfoFromDescription } from './flac-audio'
export type { DecodedFlac, DecodeFlacOptions } from './flac-audio'

// Encoding samples to FLAC
export { encodeFlac, FlacEncodeError } from './flac-encoder'
export { flacMetadataSection } from './flac-tags'
export type { EncodeFlacOptions } from './flac-encoder'
