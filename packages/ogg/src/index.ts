/**
 * Ogg for ts-audio: Opus, Vorbis and FLAC in Ogg, read and written.
 *
 * The mappings are RFC 7845 (Opus), the Vorbis I specification's Ogg section,
 * and Xiph's Ogg FLAC mapping. Each puts its headers on pages of their own,
 * then the audio, with every page stamped by the sample count at the end of
 * the last packet that ends on it.
 */

import type { AudioCodec, AudioTrack, EncodedPacket, Source, Target, VorbisComment } from '@ts-audio/core'
import { Demuxer, encodeFlacPicture, encodeVorbisComment, InputFormat, Muxer, OutputFormat, parseFlacPicture, parseVorbisCommentBody, PICTURE_FRONT_COVER, PICTURE_OTHER, PICTURE_TYPES, Reader, TAG_VENDOR, vorbisCommentToMetadata } from '@ts-audio/core'
import { flacFrameBlockSize, makeOpusHead, opusPacketDurationSamples, parseOpusHead, VorbisSampleCounter, vorbisTiming, xiphLace, xiphUnlace } from './codec-timing'
import type { OggPage } from './ogg-page'
import { calculateOggCrc, concatenate, HEADER_TYPE_BOS, HEADER_TYPE_CONTINUATION, HEADER_TYPE_EOS, NO_GRANULE, OGG_MAGIC, OggPager, packetsOfStream, parseOggPage } from './ogg-page'

const utf8 = new TextEncoder()

interface OggPacket {
  data: Uint8Array
  /** In samples of the stream's clock, at the packet's start and end. */
  start: number
  end: number
  timestamp: number
  duration: number
}

interface OggStream {
  serialNumber: number
  codec: AudioCodec
  sampleRate: number
  channels: number
  bitDepth?: number
  /** What a decoder is configured from: OpusHead, the three Vorbis headers laced, or FLAC's STREAMINFO. */
  description: Uint8Array
  vorbisComment?: VorbisComment
  preSkip: number
  packets: OggPacket[]
  /** Samples of audio, after pre-skip and end trimming. */
  length: number
  pictures: Uint8Array[]
}

interface CodecHeader {
  codec: AudioCodec
  sampleRate: number
  channels: number
  bitDepth?: number
}

/** The codec a stream's first packet announces. */
function detectCodec(data: Uint8Array): CodecHeader | null {
  if (data.length >= 30 && data[0] === 0x01 && String.fromCharCode(...data.subarray(1, 7)) === 'vorbis') {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    return { codec: 'vorbis', sampleRate: view.getUint32(12, true), channels: data[11] }
  }
  const head = parseOpusHead(data)
  if (head)
    // Opus always runs at 48 kHz; the input rate is only informational.
    return { codec: 'opus', sampleRate: 48000, channels: head.channels }
  if (data.length >= 51 && data[0] === 0x7F && String.fromCharCode(...data.subarray(1, 5)) === 'FLAC') {
    const info = data.subarray(17, 51)
    return {
      codec: 'flac',
      sampleRate: (info[10] << 12) | (info[11] << 4) | (info[12] >> 4),
      channels: ((info[12] >> 1) & 0x07) + 1,
      bitDepth: (((info[12] & 1) << 4) | (info[13] >> 4)) + 1,
    }
  }
  return null
}

/** A comment header packet -- Vorbis's or Opus's -- as its comments. */
function parseVorbisComment(data: Uint8Array): VorbisComment | null {
  if (data.length >= 7 && data[0] === 0x03 && String.fromCharCode(...data.subarray(1, 7)) === 'vorbis')
    return parseVorbisCommentBody(data.subarray(7))
  if (data.length >= 8 && String.fromCharCode(...data.subarray(0, 8)) === 'OpusTags')
    return parseVorbisCommentBody(data.subarray(8))
  return null
}

/**
 * Splits a stream's packets into its headers and its audio, and reads what
 * the headers say.
 */
function readStream(serialNumber: number, pages: OggPage[]): OggStream | null {
  const packets = packetsOfStream(pages)
  if (packets.length === 0)
    return null
  const info = detectCodec(packets[0].data)
  if (!info)
    return null

  let headerCount: number
  let description: Uint8Array
  let vorbisComment: VorbisComment | undefined
  let preSkip = 0
  let samplesOf: (packet: Uint8Array) => number
  /** Ogg FLAC's PICTURE blocks; the other mappings put pictures among the comments. */
  const pictures: Uint8Array[] = []

  if (info.codec === 'opus') {
    headerCount = 2
    description = packets[0].data
    preSkip = parseOpusHead(description)!.preSkip
    vorbisComment = packets[1] ? parseVorbisComment(packets[1].data) ?? undefined : undefined
    samplesOf = opusPacketDurationSamples
  }
  else if (info.codec === 'vorbis') {
    headerCount = 3
    if (packets.length < 3)
      return null
    description = xiphLace(packets.slice(0, 3).map(packet => packet.data))
    vorbisComment = parseVorbisComment(packets[1].data) ?? undefined
    const timing = vorbisTiming(packets[0].data, packets[2].data)
    if (!timing)
      throw new Error('The Vorbis setup header\'s modes could not be read, so the packets cannot be timed')
    const counter = new VorbisSampleCounter(timing)
    samplesOf = packet => counter.next(packet)
  }
  else {
    // The first packet says how many header packets follow it, but the
    // count is not to be trusted -- flac 1.4 says 3 and writes 2 -- so the
    // headers run until the first frame. A frame opens with a sync code no
    // metadata block can start with.
    headerCount = 1
    while (headerCount < packets.length) {
      const packet = packets[headerCount].data
      if (flacFrameBlockSize(packet) > 0)
        break
      if ((packet[0] & 0x7F) === 4)
        vorbisComment = parseVorbisCommentBody(packet.subarray(4))
      else if ((packet[0] & 0x7F) === 6)
        pictures.push(packet.subarray(4))
      headerCount++
    }
    // "fLaC" and STREAMINFO, marked as the last block.
    description = packets[0].data.slice(9, 51)
    description[4] |= 0x80
    samplesOf = flacFrameBlockSize
  }

  const audio = packets.slice(headerCount)
  const counts = audio.map(packet => samplesOf(packet.data))

  // Place the packets: the first page stamp says where the counting starts --
  // a stream cut from the middle of another starts past zero. The last page's
  // stamp says where it ends instead, short of the packets when the end is
  // trimmed, so a stream all on one page starts at zero.
  let base = 0
  let running = 0
  for (let i = 0; i < audio.length; i++) {
    running += counts[i]
    if (audio[i].pageIndex === pages.length - 1)
      break
    if (audio[i].pageGranule !== null) {
      base = Number(audio[i].pageGranule) - running
      break
    }
  }
  const lastPage = pages[pages.length - 1]
  const finalGranule = lastPage.granulePosition !== NO_GRANULE ? Number(lastPage.granulePosition) : null

  const rate = info.sampleRate
  const out: OggPacket[] = []
  let at = base
  audio.forEach((packet, i) => {
    let end = at + counts[i]
    // The last page's stamp can fall short of the last packet's end; the
    // difference is padding the encoder asks the decoder to drop.
    if (i === audio.length - 1 && finalGranule !== null && finalGranule < end)
      end = Math.max(at, finalGranule)
    out.push({ data: packet.data, start: at, end, timestamp: at / rate, duration: (end - at) / rate })
    at = end
  })
  const length = Math.max(0, (finalGranule ?? at) - base - preSkip)

  return {
    serialNumber,
    codec: info.codec,
    sampleRate: rate,
    channels: info.channels,
    bitDepth: info.bitDepth,
    description,
    vorbisComment,
    preSkip,
    packets: out,
    length,
    pictures,
  }
}

export class OggDemuxer extends Demuxer {
  private streams: Map<number, OggStream> = new Map()
  private pages: OggPage[] = []
  private primaryStream: OggStream | null = null
  private currentPacketIndex = 0

  get formatName(): string {
    return 'ogg'
  }

  get mimeType(): string {
    if (this.primaryStream?.codec === 'opus') return 'audio/ogg; codecs=opus'
    if (this.primaryStream?.codec === 'vorbis') return 'audio/ogg; codecs=vorbis'
    if (this.primaryStream?.codec === 'flac') return 'audio/ogg; codecs=flac'
    return 'audio/ogg'
  }

  async init(): Promise<void> {
    return this.initOnce(async () => {
      await this.scanPages()
      this.buildStreams()
      this.buildTrack()
    })
  }

  private async scanPages(): Promise<void> {
    this.reader.position = 0
    const fileSize = await this.reader.getSize()
    const maxPos = fileSize ?? Number.MAX_SAFE_INTEGER

    while (this.reader.position < maxPos - 27) {
      const pos = this.reader.position
      const headerData = await this.reader.readBytes(27)
      if (!headerData) break

      if (headerData[0] !== 0x4F || headerData[1] !== 0x67
        || headerData[2] !== 0x67 || headerData[3] !== 0x53) {
        this.reader.position = pos + 1
        continue
      }

      const segmentCount = headerData[26]
      const segmentTable = await this.reader.readBytes(segmentCount)
      if (!segmentTable) break

      let dataSize = 0
      for (let i = 0; i < segmentCount; i++)
        dataSize += segmentTable[i]

      const pageData = await this.reader.readBytes(dataSize)
      if (!pageData) break

      const fullPage = new Uint8Array(27 + segmentCount + dataSize)
      fullPage.set(headerData, 0)
      fullPage.set(segmentTable, 27)
      fullPage.set(pageData, 27 + segmentCount)

      const page = parseOggPage(fullPage, 0)
      if (page) {
        page.offset = pos
        this.pages.push(page)
      }
    }
  }

  private buildStreams(): void {
    const bySerial = new Map<number, OggPage[]>()
    for (const page of this.pages) {
      const list = bySerial.get(page.serialNumber)
      if (list) list.push(page)
      else bySerial.set(page.serialNumber, [page])
    }
    for (const [serial, pages] of bySerial) {
      const stream = readStream(serial, pages)
      if (stream) {
        this.streams.set(serial, stream)
        this.primaryStream ??= stream
      }
    }
  }

  private buildTrack(): void {
    const stream = this.primaryStream
    if (!stream) {
      this._tracks = []
      this._duration = 0
      this._metadata = {}
      return
    }

    const track: AudioTrack = {
      type: 'audio',
      id: 1,
      index: 0,
      codec: stream.codec,
      sampleRate: stream.sampleRate,
      channels: stream.channels,
      bitDepth: stream.bitDepth,
      isDefault: true,
      codecDescription: stream.description,
    }
    this._tracks = [track]
    this._duration = stream.length / stream.sampleRate
    const metadata = stream.vorbisComment ? vorbisCommentToMetadata(stream.vorbisComment) : {}
    for (const block of stream.pictures) {
      try {
        const picture = parseFlacPicture(block)
        ;(metadata.coverArt ??= []).push({
          data: picture.data,
          mimeType: picture.mimeType,
          description: picture.description || PICTURE_TYPES[picture.type] || 'Unknown',
        })
      }
      catch {
        // A malformed picture is skipped; the tags still stand.
      }
    }
    this._metadata = metadata
  }

  async readPacket(trackId: number): Promise<EncodedPacket | null> {
    if (trackId !== 1 || !this.primaryStream || this.currentPacketIndex >= this.primaryStream.packets.length)
      return null
    const packet = this.primaryStream.packets[this.currentPacketIndex++]
    return {
      data: packet.data,
      timestamp: packet.timestamp,
      duration: packet.duration,
      isKeyframe: true,
      trackId: 1,
    }
  }

  async seek(timeInSeconds: number): Promise<void> {
    if (!this.primaryStream) return
    for (let i = 0; i < this.primaryStream.packets.length; i++) {
      if (this.primaryStream.packets[i].timestamp >= timeInSeconds) {
        this.currentPacketIndex = Math.max(0, i - 1)
        return
      }
    }
    this.currentPacketIndex = this.primaryStream.packets.length
  }
}

/** A fixed serial number, so the same input gives the same bytes. */
const SERIAL_NUMBER = 0x54534155 // "TSAU"

export class OggMuxer extends Muxer {
  private packets: EncodedPacket[] = []
  private codec: AudioCodec = 'opus'
  private sampleRate = 48000
  private channels = 2
  private description: Uint8Array | null = null

  get formatName(): string {
    return 'ogg'
  }

  get mimeType(): string {
    return `audio/ogg; codecs=${this.codec}`
  }

  protected onTrackAdded(track: { type: string, config: { codec: AudioCodec, sampleRate: number, channels: number, codecDescription?: Uint8Array } }): void {
    if (track.type === 'audio') {
      this.codec = track.config.codec
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.description = track.config.codecDescription ?? null
    }
  }

  protected async writeHeader(): Promise<void> {
    // The headers carry the tags, so everything is written at the end.
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.packets.push(packet)
  }

  protected async writeTrailer(): Promise<void> {
    const pager = new OggPager(SERIAL_NUMBER)
    let samplesOf: (packet: Uint8Array) => number
    let rate = this.sampleRate

    if (this.codec === 'opus') {
      const head = this.description && parseOpusHead(this.description)
        ? this.description
        : makeOpusHead(this.channels, this.sampleRate)
      rate = 48000
      pager.add(head, 0n, true)
      pager.add(concatenate([utf8.encode('OpusTags'), encodeVorbisComment(this.metadata, TAG_VENDOR, { pictures: true })]), 0n, true)
      samplesOf = opusPacketDurationSamples
    }
    else if (this.codec === 'vorbis') {
      const headers = this.description ? xiphUnlace(this.description) : null
      if (!headers || headers.length !== 3 || headers[0][0] !== 1 || headers[2][0] !== 5)
        throw new Error('A Vorbis track needs its three headers as the track description, laced as Matroska and WebCodecs lace them')
      const timing = vorbisTiming(headers[0], headers[2])
      if (!timing)
        throw new Error('The Vorbis setup header\'s modes could not be read, so the packets cannot be timed')
      const comment = concatenate([
        new Uint8Array([0x03, 0x76, 0x6F, 0x72, 0x62, 0x69, 0x73]), // 3, "vorbis"
        encodeVorbisComment(this.metadata, TAG_VENDOR, { pictures: true }),
        new Uint8Array([0x01]), // framing bit
      ])
      pager.add(headers[0], 0n, true)
      pager.add(comment, 0n)
      pager.add(headers[2], 0n, true)
      const counter = new VorbisSampleCounter(timing)
      samplesOf = packet => counter.next(packet)
    }
    else if (this.codec === 'flac') {
      for (const header of this.flacHeaders())
        pager.add(header.packet, 0n, header.flush)
      samplesOf = (packet) => {
        const samples = flacFrameBlockSize(packet)
        if (!samples)
          throw new Error('A FLAC packet is not a FLAC frame')
        return samples
      }
    }
    else {
      throw new Error(`Ogg carries Opus, Vorbis and FLAC, not ${this.codec}`)
    }

    let granule = 0
    this.packets.forEach((packet, i) => {
      let samples = samplesOf(packet.data)
      // A shorter stated duration on the last packet is end trimming, which
      // Ogg expresses as a last stamp short of the full packet.
      if (i === this.packets.length - 1 && packet.duration !== undefined) {
        const stated = Math.round(packet.duration * rate)
        if (stated >= 0 && stated < samples)
          samples = stated
      }
      granule += samples
      pager.add(packet.data, BigInt(granule))
    })

    for (const page of pager.finish())
      await this.writer.writeBytes(page)
  }

  /** The Ogg FLAC mapping's headers: a first packet with STREAMINFO, then the tags. */
  private flacHeaders(): { packet: Uint8Array, flush: boolean }[] {
    const info = flacStreamInfo(this.description)
    if (!info)
      throw new Error('A FLAC track needs its STREAMINFO as the track description')
    const streamInfo = info.slice()
    // Count what is actually here: the source's totals hold only if every
    // frame came across, and its MD5 only then too.
    let total = 0
    let minBlock = Number.POSITIVE_INFINITY
    let maxBlock = 0
    let minFrame = Number.POSITIVE_INFINITY
    let maxFrame = 0
    this.packets.forEach((packet, i) => {
      const size = flacFrameBlockSize(packet.data)
      total += size
      if (i < this.packets.length - 1)
        minBlock = Math.min(minBlock, size)
      maxBlock = Math.max(maxBlock, size)
      minFrame = Math.min(minFrame, packet.data.length)
      maxFrame = Math.max(maxFrame, packet.data.length)
    })
    if (!Number.isFinite(minBlock)) minBlock = maxBlock
    if (!Number.isFinite(minFrame)) minFrame = 0
    const view = new DataView(streamInfo.buffer)
    const sourceTotal = (streamInfo[13] & 0x0F) * 2 ** 32 + view.getUint32(14, false)
    view.setUint16(0, Math.max(16, minBlock), false)
    view.setUint16(2, Math.max(16, maxBlock), false)
    for (const [at, value] of [[4, minFrame], [7, maxFrame]] as const) {
      streamInfo[at] = (value >> 16) & 0xFF
      streamInfo[at + 1] = (value >> 8) & 0xFF
      streamInfo[at + 2] = value & 0xFF
    }
    streamInfo[13] = (streamInfo[13] & 0xF0) | (Math.floor(total / 2 ** 32) & 0x0F)
    view.setUint32(14, total >>> 0, false)
    if (sourceTotal !== total)
      streamInfo.fill(0, 18, 34)

    const comment = encodeVorbisComment(this.metadata)
    const block = (type: number, body: Uint8Array, last: boolean): Uint8Array => {
      const out = new Uint8Array(4 + body.length)
      out[0] = (last ? 0x80 : 0) | type
      out[1] = (body.length >> 16) & 0xFF
      out[2] = (body.length >> 8) & 0xFF
      out[3] = body.length & 0xFF
      out.set(body, 4)
      return out
    }
    // libFLAC writes a comment block even when it is empty; so does this.
    // Each further metadata block is a header packet of its own.
    const art = this.metadata.coverArt ?? []
    const blocks = [
      block(4, comment, art.length === 0),
      ...art.map((picture, i) => block(6, encodeFlacPicture(picture, i === 0 ? PICTURE_FRONT_COVER : PICTURE_OTHER), i === art.length - 1)),
    ]
    const first = concatenate([
      new Uint8Array([0x7F, 0x46, 0x4C, 0x41, 0x43, 1, 0, blocks.length >> 8, blocks.length & 0xFF]), // 0x7F "FLAC", mapping 1.0, header count
      new Uint8Array([0x66, 0x4C, 0x61, 0x43]), // "fLaC"
      block(0, streamInfo, false),
    ])
    return [
      { packet: first, flush: true },
      ...blocks.map((packet, i) => ({ packet, flush: i === blocks.length - 1 })),
    ]
  }
}

/** STREAMINFO's 34 bytes from any of the shapes a FLAC description comes in. */
function flacStreamInfo(description: Uint8Array | null): Uint8Array | null {
  if (!description)
    return null
  if (description.length === 34)
    return description
  let at = 0
  if (description.length >= 4 && String.fromCharCode(...description.subarray(0, 4)) === 'fLaC')
    at = 4
  if (description.length >= at + 38 && (description[at] & 0x7F) === 0 && description[at + 3] === 34)
    return description.subarray(at + 4, at + 38)
  return null
}

export class OggInputFormat extends InputFormat {
  get name(): string { return 'ogg' }
  get mimeType(): string { return 'audio/ogg' }
  get extensions(): string[] { return ['ogg', 'oga', 'ogx', 'spx', 'opus'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    reader.position = 0
    const magic = await reader.readU32BE()
    return magic === OGG_MAGIC
  }

  createDemuxer(source: Source): Demuxer {
    return new OggDemuxer(source)
  }
}

export class OggOutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['vorbis', 'opus', 'flac'] }
  get name(): string { return 'ogg' }
  get mimeType(): string { return 'audio/ogg' }
  get extension(): string { return 'ogg' }

  createMuxer(target: Target): Muxer {
    return new OggMuxer(target)
  }
}

export const OGG: OggInputFormat = new OggInputFormat()
export const OGG_OUTPUT: OggOutputFormat = new OggOutputFormat()

export type { OggPage, OggPacket, OggStream }
export { calculateOggCrc, detectCodec, parseOggPage, parseVorbisComment, vorbisCommentToMetadata }
export { HEADER_TYPE_BOS, HEADER_TYPE_CONTINUATION, HEADER_TYPE_EOS }
export { OGG_MAGIC, oggPageCrcMatches, OggPager, packetsOfStream } from './ogg-page'
export { flacFrameBlockSize, makeOpusHead, opusPacketDurationSamples, parseOpusHead, VorbisSampleCounter, vorbisModeBlockFlags, vorbisTiming, xiphLace, xiphUnlace } from './codec-timing'
export type { OpusHeadInfo, VorbisTiming } from './codec-timing'
