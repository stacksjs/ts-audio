/**
 * WAV codec package for ts-audio
 * Implements RIFF/WAVE format demuxing/muxing
 */

import type { Source, Target, AudioTrack, EncodedPacket, AudioMetadata, SampleFormat, AudioCodec } from '@ts-audio/core'
import type { PcmEncoding } from '@ts-audio/core'
import { InputFormat, OutputFormat, Demuxer, Muxer, Reader, encodeRiffInfo, pcmCodec } from '@ts-audio/core'

// RIFF chunk IDs
const RIFF_MAGIC = 0x52494646 // "RIFF"
const RF64_MAGIC = 0x52463634 // "RF64"
const WAVE_MAGIC = 0x57415645 // "WAVE"
const FMT_MAGIC = 0x666D7420  // "fmt "
const DATA_MAGIC = 0x64617461 // "data"
const DS64_MAGIC = 0x64733634 // "ds64"
const LIST_MAGIC = 0x4C495354 // "LIST"
const INFO_MAGIC = 0x494E464F // "INFO"

// RF64 size placeholder (indicates size is in ds64 chunk)
const RF64_SIZE_PLACEHOLDER = 0xFFFFFFFF

// WAV format codes
const WAVE_FORMAT_PCM = 0x0001
const WAVE_FORMAT_IEEE_FLOAT = 0x0003
const WAVE_FORMAT_ALAW = 0x0006
const WAVE_FORMAT_MULAW = 0x0007
const WAVE_FORMAT_EXTENSIBLE = 0xFFFE

// INFO chunk tags
const INFO_TAGS: Record<string, keyof AudioMetadata> = {
  'INAM': 'title',
  'IART': 'artist',
  'IPRD': 'album',
  'ICMT': 'comment',
  'ICOP': 'copyright',
  'ICRD': 'date',
  'IGNR': 'genre',
  'ITRK': 'trackNumber',
  'ISFT': 'encoder',
}

interface WavFormat {
  formatCode: number
  channels: number
  sampleRate: number
  byteRate: number
  blockAlign: number
  bitsPerSample: number
  validBitsPerSample?: number
  channelMask?: number
  subFormat?: Uint8Array
}

interface RiffChunk {
  id: number
  size: number
  offset: number
}

interface Ds64Chunk {
  riffSize: bigint
  dataSize: bigint
  sampleCount: bigint
  tableLength: number
}

/**
 * The codec as the rest of ts-audio names it -- pcm_s16le, pcm_u8, pcm_alaw
 * -- so the core's PCM decoder can read the packets. A bare "pcm" said only
 * that it was PCM, and the decoder refused it.
 */
function formatToCodec(format: WavFormat): AudioCodec {
  switch (format.formatCode) {
    case WAVE_FORMAT_ALAW: return pcmCodec('alaw')
    case WAVE_FORMAT_MULAW: return pcmCodec('mulaw')
    default: return pcmCodec(formatToSampleFormat(format) as PcmEncoding)
  }
}

/** The format tag a track's codec is written with. */
function codecToFormatCode(codec: AudioCodec | undefined, sampleFormat: SampleFormat | undefined): number {
  if (codec === 'pcm_alaw') return WAVE_FORMAT_ALAW
  if (codec === 'pcm_mulaw') return WAVE_FORMAT_MULAW
  if (codec?.startsWith('pcm_f') || sampleFormat === 'f32' || sampleFormat === 'f64') return WAVE_FORMAT_IEEE_FLOAT
  return WAVE_FORMAT_PCM
}

function formatToSampleFormat(format: WavFormat): SampleFormat {
  if (format.formatCode === WAVE_FORMAT_IEEE_FLOAT) {
    return format.bitsPerSample === 64 ? 'f64' : 'f32'
  }

  switch (format.bitsPerSample) {
    case 8: return 'u8'
    case 16: return 's16'
    case 24: return 's24'
    case 32: return 's32'
    default: return 's16'
  }
}

export class WavDemuxer extends Demuxer {
  private format: WavFormat | null = null
  private dataChunk: RiffChunk | null = null
  private ds64: Ds64Chunk | null = null
  private isRf64 = false
  private currentPosition = 0
  private bytesPerSample = 0
  private samplesRead = 0
  private totalSamples = 0

  get formatName(): string {
    return this.isRf64 ? 'rf64' : 'wav'
  }

  get mimeType(): string {
    return 'audio/wav'
  }

  async init(): Promise<void> {
    return this.initOnce(async () => {

      this.reader.position = 0

      // Read RIFF/RF64 header
      const riffMagic = await this.reader.readU32BE()
      if (riffMagic === RF64_MAGIC) {
        this.isRf64 = true
      }
      else if (riffMagic !== RIFF_MAGIC) {
        throw new Error('Invalid WAV file: missing RIFF/RF64 header')
      }

      let fileSize = await this.reader.readU32LE()
      const waveMagic = await this.reader.readU32BE()

      if (waveMagic !== WAVE_MAGIC) {
        throw new Error('Invalid WAV file: missing WAVE identifier')
      }

      // Parse chunks - first pass to find ds64 if RF64
      const metadata: AudioMetadata = {}
      let infoChunk: { [key: string]: string } = {}

      // For RF64, we need to read ds64 first to get actual sizes
      if (this.isRf64) {
        // ds64 must be the first chunk after WAVE
        const ds64Id = await this.reader.readU32BE()
        const ds64Size = await this.reader.readU32LE()

        if (ds64Id === DS64_MAGIC && ds64Size !== null) {
          await this.parseDs64Chunk(ds64Size)
          fileSize = Number(this.ds64!.riffSize & 0xFFFFFFFFn)
        }
        else {
          throw new Error('Invalid RF64 file: ds64 chunk must be first')
        }
      }

      // Continue parsing remaining chunks
      const endPosition = this.isRf64 && this.ds64
        ? Number(this.ds64.riffSize) + 8
        : 8 + fileSize!

      while (this.reader.position < endPosition) {
        const chunkId = await this.reader.readU32BE()
        let chunkSize = await this.reader.readU32LE()

        if (chunkId === null || chunkSize === null) break

        // For RF64, check if size is placeholder
        if (this.isRf64 && this.ds64 && chunkSize === RF64_SIZE_PLACEHOLDER) {
          if (chunkId === DATA_MAGIC) {
            chunkSize = Number(this.ds64.dataSize)
          }
        }

        const chunkOffset = this.reader.position

        if (chunkId === FMT_MAGIC) {
          await this.parseFmtChunk(chunkSize)
        }
        else if (chunkId === DATA_MAGIC) {
          const actualSize = this.isRf64 && this.ds64 && chunkSize === RF64_SIZE_PLACEHOLDER
            ? Number(this.ds64.dataSize)
            : chunkSize
          this.dataChunk = { id: chunkId, size: actualSize, offset: chunkOffset }
        }
        else if (chunkId === DS64_MAGIC) {
          // Already parsed above for RF64
        }
        else if (chunkId === LIST_MAGIC) {
          const listType = await this.reader.readU32BE()
          if (listType === INFO_MAGIC) {
            infoChunk = await this.parseInfoChunk(chunkSize - 4)
          }
        }

        // Move to next chunk (align to 16-bit boundary)
        const nextPos = chunkOffset + chunkSize + (chunkSize % 2)
        if (nextPos > this.reader.position) {
          this.reader.position = nextPos
        }
      }

      // Convert INFO chunk to metadata
      for (const [tag, key] of Object.entries(INFO_TAGS)) {
        if (infoChunk[tag]) {
          if (key === 'trackNumber') {
            metadata.trackNumber = Number.parseInt(infoChunk[tag], 10)
          }
          else {
            (metadata as Record<string, unknown>)[key] = infoChunk[tag]
          }
        }
      }
      // ICRD is a date; its year is what the other formats report.
      const year = metadata.date ? Number.parseInt(metadata.date.substring(0, 4), 10) : Number.NaN
      if (!Number.isNaN(year))
        metadata.year = year

      this._metadata = metadata

      if (!this.format) {
        throw new Error('Invalid WAV file: missing fmt chunk')
      }

      if (!this.dataChunk) {
        throw new Error('Invalid WAV file: missing data chunk')
      }

      // Calculate sample info
      this.bytesPerSample = this.format.bitsPerSample / 8
      this.totalSamples = this.dataChunk.size / (this.bytesPerSample * this.format.channels)

      // Build track info
      const track: AudioTrack = {
        type: 'audio',
        id: 1,
        index: 0,
        codec: formatToCodec(this.format),
        sampleRate: this.format.sampleRate,
        channels: this.format.channels,
        bitDepth: this.format.bitsPerSample,
        sampleFormat: formatToSampleFormat(this.format),
        bitrate: this.format.byteRate * 8,
        isDefault: true,
      }

      this._tracks = [track]
      this._duration = this.totalSamples / this.format.sampleRate

      // Set position to start of audio data
      this.currentPosition = this.dataChunk.offset
    })
  }

  private async parseFmtChunk(size: number): Promise<void> {
    let formatCode = await this.reader.readU16LE()
    const channels = await this.reader.readU16LE()
    const sampleRate = await this.reader.readU32LE()
    const byteRate = await this.reader.readU32LE()
    const blockAlign = await this.reader.readU16LE()
    const bitsPerSample = await this.reader.readU16LE()

    this.format = {
      formatCode: formatCode!,
      channels: channels!,
      sampleRate: sampleRate!,
      byteRate: byteRate!,
      blockAlign: blockAlign!,
      bitsPerSample: bitsPerSample!,
    }

    // Read extended format info
    if (size > 16) {
      const extSize = await this.reader.readU16LE()
      if (extSize && extSize >= 22 && formatCode === WAVE_FORMAT_EXTENSIBLE) {
        this.format.validBitsPerSample = await this.reader.readU16LE() ?? undefined
        this.format.channelMask = await this.reader.readU32LE() ?? undefined
        this.format.subFormat = await this.reader.readBytes(16) ?? undefined
        if (this.format.subFormat?.byteLength === 16) {
          formatCode = new DataView(
            this.format.subFormat.buffer,
            this.format.subFormat.byteOffset,
            this.format.subFormat.byteLength,
          ).getUint16(0, true)
          this.format.formatCode = formatCode
        }
      }
    }

    const supported = new Set([WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_ALAW, WAVE_FORMAT_MULAW])
    if (formatCode === null || !supported.has(formatCode)) {
      const tag = formatCode === null ? 'truncated' : `0x${formatCode.toString(16).padStart(4, '0')}`
      throw new TypeError(`Unsupported WAVE format tag: ${tag}`)
    }
    const validDepth = formatCode === WAVE_FORMAT_IEEE_FLOAT
      ? bitsPerSample === 32 || bitsPerSample === 64
      : formatCode === WAVE_FORMAT_PCM
        ? bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32
        : bitsPerSample === 8
    if (!validDepth) throw new TypeError(`Unsupported ${bitsPerSample}-bit WAVE sample format`)
  }

  private async parseDs64Chunk(size: number): Promise<void> {
    // ds64 chunk contains 64-bit sizes for RF64 files
    const riffSizeLow = await this.reader.readU32LE()
    const riffSizeHigh = await this.reader.readU32LE()
    const dataSizeLow = await this.reader.readU32LE()
    const dataSizeHigh = await this.reader.readU32LE()
    const sampleCountLow = await this.reader.readU32LE()
    const sampleCountHigh = await this.reader.readU32LE()
    const tableLength = await this.reader.readU32LE()

    this.ds64 = {
      riffSize: BigInt(riffSizeLow!) | (BigInt(riffSizeHigh!) << 32n),
      dataSize: BigInt(dataSizeLow!) | (BigInt(dataSizeHigh!) << 32n),
      sampleCount: BigInt(sampleCountLow!) | (BigInt(sampleCountHigh!) << 32n),
      tableLength: tableLength!,
    }

    // Skip any table entries
    if (size > 28 && tableLength! > 0) {
      await this.reader.skip(size - 28)
    }
  }

  private async parseInfoChunk(size: number): Promise<Record<string, string>> {
    const info: Record<string, string> = {}
    const endPos = this.reader.position + size

    while (this.reader.position < endPos - 8) {
      const tagId = await this.reader.readFourCC()
      const tagSize = await this.reader.readU32LE()

      if (!tagId || tagSize === null) break

      const tagData = await this.reader.readBytes(tagSize)
      if (tagData) {
        // Remove null terminator and decode
        let nullIndex = tagData.indexOf(0)
        if (nullIndex === -1) nullIndex = tagData.length
        info[tagId] = new TextDecoder().decode(tagData.subarray(0, nullIndex))
      }

      // Align to 16-bit boundary
      if (tagSize % 2) await this.reader.skip(1)
    }

    return info
  }

  async readPacket(trackId: number): Promise<EncodedPacket | null> {
    if (trackId !== 1 || !this.format || !this.dataChunk) {
      return null
    }

    const remaining = this.dataChunk.size - (this.currentPosition - this.dataChunk.offset)
    if (remaining <= 0) return null

    // Read a chunk of samples (e.g., 4096 samples worth)
    const samplesToRead = Math.min(4096, remaining / (this.bytesPerSample * this.format.channels))
    const bytesToRead = Math.floor(samplesToRead) * this.bytesPerSample * this.format.channels

    this.reader.position = this.currentPosition
    const data = await this.reader.readBytes(bytesToRead)

    if (!data || data.length === 0) return null

    const timestamp = this.samplesRead / this.format.sampleRate
    const duration = (data.length / (this.bytesPerSample * this.format.channels)) / this.format.sampleRate

    this.currentPosition += data.length
    this.samplesRead += data.length / (this.bytesPerSample * this.format.channels)

    return {
      data,
      timestamp,
      duration,
      isKeyframe: true,
      trackId: 1,
    }
  }

  async seek(timeInSeconds: number): Promise<void> {
    if (!this.format || !this.dataChunk) return

    const targetSample = Math.floor(timeInSeconds * this.format.sampleRate)
    const byteOffset = targetSample * this.bytesPerSample * this.format.channels

    this.currentPosition = this.dataChunk.offset + Math.min(byteOffset, this.dataChunk.size)
    this.samplesRead = targetSample
  }
}

export class WavMuxer extends Muxer {
  private audioData: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private bitsPerSample = 16
  private formatCode = WAVE_FORMAT_PCM

  get formatName(): string {
    return 'wav'
  }

  get mimeType(): string {
    return 'audio/wav'
  }

  protected onTrackAdded(track: { type: string, config: { codec?: AudioCodec, sampleRate: number, channels: number, bitDepth?: number, sampleFormat?: SampleFormat } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.formatCode = codecToFormatCode(track.config.codec, track.config.sampleFormat)
      // A-law and mu-law are a byte a sample, whatever depth a track states.
      this.bitsPerSample = this.formatCode === WAVE_FORMAT_ALAW || this.formatCode === WAVE_FORMAT_MULAW ? 8 : track.config.bitDepth ?? 16
    }
  }

  protected async writeHeader(): Promise<void> {
    // Header will be written in writeTrailer when we know the data size
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.audioData.push(packet.data)
  }

  protected async writeTrailer(): Promise<void> {
    const totalDataSize = this.audioData.reduce((sum, data) => sum + data.length, 0)
    const bytesPerSample = this.bitsPerSample / 8
    const blockAlign = this.channels * bytesPerSample
    const byteRate = this.sampleRate * blockAlign
    const formatCode = this.formatCode
    const info = encodeRiffInfo(this.metadata)

    // Write RIFF header
    await this.writer.writeFourCC('RIFF')
    await this.writer.writeU32LE(36 + (info?.length ?? 0) + totalDataSize)
    await this.writer.writeFourCC('WAVE')

    // Write fmt chunk
    await this.writer.writeFourCC('fmt ')
    await this.writer.writeU32LE(16) // chunk size
    await this.writer.writeU16LE(formatCode)
    await this.writer.writeU16LE(this.channels)
    await this.writer.writeU32LE(this.sampleRate)
    await this.writer.writeU32LE(byteRate)
    await this.writer.writeU16LE(blockAlign)
    await this.writer.writeU16LE(this.bitsPerSample)

    // Tags sit between fmt and data, so a reader that stops at data sees them.
    if (info)
      await this.writer.writeBytes(info)

    // Write data chunk
    await this.writer.writeFourCC('data')
    await this.writer.writeU32LE(totalDataSize)

    // Write audio data
    for (const data of this.audioData) {
      await this.writer.writeBytes(data)
    }
  }
}

/**
 * RF64Muxer - Muxer for RF64 (64-bit WAV) files
 * Supports files larger than 4GB
 */
export class Rf64Muxer extends Muxer {
  private audioData: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private bitsPerSample = 16
  private formatCode = WAVE_FORMAT_PCM
  private totalSamples = 0

  get formatName(): string {
    return 'rf64'
  }

  get mimeType(): string {
    return 'audio/wav'
  }

  protected onTrackAdded(track: { type: string, config: { codec?: AudioCodec, sampleRate: number, channels: number, bitDepth?: number, sampleFormat?: SampleFormat } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.formatCode = codecToFormatCode(track.config.codec, track.config.sampleFormat)
      // A-law and mu-law are a byte a sample, whatever depth a track states.
      this.bitsPerSample = this.formatCode === WAVE_FORMAT_ALAW || this.formatCode === WAVE_FORMAT_MULAW ? 8 : track.config.bitDepth ?? 16
    }
  }

  protected async writeHeader(): Promise<void> {
    // Header will be written in writeTrailer when we know the data size
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.audioData.push(packet.data)
    const samplesInPacket = packet.data.length / ((this.bitsPerSample / 8) * this.channels)
    this.totalSamples += samplesInPacket
  }

  protected async writeTrailer(): Promise<void> {
    const totalDataSize = this.audioData.reduce((sum, data) => sum + data.length, 0)
    const bytesPerSample = this.bitsPerSample / 8
    const blockAlign = this.channels * bytesPerSample
    const byteRate = this.sampleRate * blockAlign
    const formatCode = this.formatCode

    // Calculate sizes
    const ds64ChunkSize = 28 // Fixed size for ds64 (no table entries)
    const fmtChunkSize = 16
    const info = encodeRiffInfo(this.metadata)
    const headerSize = 12 + (8 + ds64ChunkSize) + (8 + fmtChunkSize) + (info?.length ?? 0) + 8 // RF64 + ds64 + fmt + data header
    const riffSize = BigInt(headerSize - 8 + totalDataSize)
    const dataSize = BigInt(totalDataSize)

    // Write RF64 header
    await this.writer.writeFourCC('RF64')
    await this.writer.writeU32LE(RF64_SIZE_PLACEHOLDER) // Placeholder, actual size in ds64
    await this.writer.writeFourCC('WAVE')

    // Write ds64 chunk (must be first chunk after WAVE)
    await this.writer.writeFourCC('ds64')
    await this.writer.writeU32LE(ds64ChunkSize)

    // riffSize (64-bit LE)
    await this.writer.writeU32LE(Number(riffSize & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((riffSize >> 32n) & 0xFFFFFFFFn))

    // dataSize (64-bit LE)
    await this.writer.writeU32LE(Number(dataSize & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((dataSize >> 32n) & 0xFFFFFFFFn))

    // sampleCount (64-bit LE)
    const sampleCount = BigInt(Math.floor(this.totalSamples))
    await this.writer.writeU32LE(Number(sampleCount & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((sampleCount >> 32n) & 0xFFFFFFFFn))

    // tableLength (no table entries)
    await this.writer.writeU32LE(0)

    // Write fmt chunk
    await this.writer.writeFourCC('fmt ')
    await this.writer.writeU32LE(fmtChunkSize)
    await this.writer.writeU16LE(formatCode)
    await this.writer.writeU16LE(this.channels)
    await this.writer.writeU32LE(this.sampleRate)
    await this.writer.writeU32LE(byteRate)
    await this.writer.writeU16LE(blockAlign)
    await this.writer.writeU16LE(this.bitsPerSample)

    // Tags sit between fmt and data, so a reader that stops at data sees them.
    if (info)
      await this.writer.writeBytes(info)

    // Write data chunk with placeholder size
    await this.writer.writeFourCC('data')
    await this.writer.writeU32LE(RF64_SIZE_PLACEHOLDER) // Placeholder, actual size in ds64

    // Write audio data
    for (const data of this.audioData) {
      await this.writer.writeBytes(data)
    }
  }
}

/**
 * WavMuxer with automatic RF64 upgrade
 * Automatically switches to RF64 format when data exceeds 4GB
 */
export class AutoWavMuxer extends Muxer {
  private audioData: Uint8Array[] = []
  private sampleRate = 44100
  private channels = 2
  private bitsPerSample = 16
  private formatCode = WAVE_FORMAT_PCM
  private totalSamples = 0
  private totalDataSize = 0
  private needsRf64 = false

  // 4GB - header overhead
  private static readonly MAX_WAV_SIZE = 0xFFFFFFFF - 100

  get formatName(): string {
    return this.needsRf64 ? 'rf64' : 'wav'
  }

  get mimeType(): string {
    return 'audio/wav'
  }

  protected onTrackAdded(track: { type: string, config: { codec?: AudioCodec, sampleRate: number, channels: number, bitDepth?: number, sampleFormat?: SampleFormat } }): void {
    if (track.type === 'audio') {
      this.sampleRate = track.config.sampleRate
      this.channels = track.config.channels
      this.formatCode = codecToFormatCode(track.config.codec, track.config.sampleFormat)
      // A-law and mu-law are a byte a sample, whatever depth a track states.
      this.bitsPerSample = this.formatCode === WAVE_FORMAT_ALAW || this.formatCode === WAVE_FORMAT_MULAW ? 8 : track.config.bitDepth ?? 16
    }
  }

  protected async writeHeader(): Promise<void> {
    // Header will be written in writeTrailer
  }

  protected async writeAudioPacket(_track: unknown, packet: EncodedPacket): Promise<void> {
    this.audioData.push(packet.data)
    this.totalDataSize += packet.data.length

    const samplesInPacket = packet.data.length / ((this.bitsPerSample / 8) * this.channels)
    this.totalSamples += samplesInPacket

    // Check if we need to upgrade to RF64
    if (this.totalDataSize > AutoWavMuxer.MAX_WAV_SIZE) {
      this.needsRf64 = true
    }
  }

  protected async writeTrailer(): Promise<void> {
    if (this.needsRf64) {
      await this.writeRf64Trailer()
    }
    else {
      await this.writeWavTrailer()
    }
  }

  private async writeWavTrailer(): Promise<void> {
    const bytesPerSample = this.bitsPerSample / 8
    const blockAlign = this.channels * bytesPerSample
    const byteRate = this.sampleRate * blockAlign
    const formatCode = this.formatCode
    const info = encodeRiffInfo(this.metadata)

    // Write RIFF header
    await this.writer.writeFourCC('RIFF')
    await this.writer.writeU32LE(36 + (info?.length ?? 0) + this.totalDataSize)
    await this.writer.writeFourCC('WAVE')

    // Write fmt chunk
    await this.writer.writeFourCC('fmt ')
    await this.writer.writeU32LE(16)
    await this.writer.writeU16LE(formatCode)
    await this.writer.writeU16LE(this.channels)
    await this.writer.writeU32LE(this.sampleRate)
    await this.writer.writeU32LE(byteRate)
    await this.writer.writeU16LE(blockAlign)
    await this.writer.writeU16LE(this.bitsPerSample)

    // Tags sit between fmt and data, so a reader that stops at data sees them.
    if (info)
      await this.writer.writeBytes(info)

    // Write data chunk
    await this.writer.writeFourCC('data')
    await this.writer.writeU32LE(this.totalDataSize)

    // Write audio data
    for (const data of this.audioData) {
      await this.writer.writeBytes(data)
    }
  }

  private async writeRf64Trailer(): Promise<void> {
    const bytesPerSample = this.bitsPerSample / 8
    const blockAlign = this.channels * bytesPerSample
    const byteRate = this.sampleRate * blockAlign
    const formatCode = this.formatCode

    const ds64ChunkSize = 28
    const fmtChunkSize = 16
    const info = encodeRiffInfo(this.metadata)
    const headerSize = 12 + (8 + ds64ChunkSize) + (8 + fmtChunkSize) + (info?.length ?? 0) + 8
    const riffSize = BigInt(headerSize - 8 + this.totalDataSize)
    const dataSize = BigInt(this.totalDataSize)

    // Write RF64 header
    await this.writer.writeFourCC('RF64')
    await this.writer.writeU32LE(RF64_SIZE_PLACEHOLDER)
    await this.writer.writeFourCC('WAVE')

    // Write ds64 chunk
    await this.writer.writeFourCC('ds64')
    await this.writer.writeU32LE(ds64ChunkSize)

    await this.writer.writeU32LE(Number(riffSize & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((riffSize >> 32n) & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number(dataSize & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((dataSize >> 32n) & 0xFFFFFFFFn))

    const sampleCount = BigInt(Math.floor(this.totalSamples))
    await this.writer.writeU32LE(Number(sampleCount & 0xFFFFFFFFn))
    await this.writer.writeU32LE(Number((sampleCount >> 32n) & 0xFFFFFFFFn))
    await this.writer.writeU32LE(0) // tableLength

    // Write fmt chunk
    await this.writer.writeFourCC('fmt ')
    await this.writer.writeU32LE(fmtChunkSize)
    await this.writer.writeU16LE(formatCode)
    await this.writer.writeU16LE(this.channels)
    await this.writer.writeU32LE(this.sampleRate)
    await this.writer.writeU32LE(byteRate)
    await this.writer.writeU16LE(blockAlign)
    await this.writer.writeU16LE(this.bitsPerSample)

    // Tags sit between fmt and data, so a reader that stops at data sees them.
    if (info)
      await this.writer.writeBytes(info)

    // Write data chunk
    await this.writer.writeFourCC('data')
    await this.writer.writeU32LE(RF64_SIZE_PLACEHOLDER)

    // Write audio data
    for (const data of this.audioData) {
      await this.writer.writeBytes(data)
    }
  }
}

export class WavInputFormat extends InputFormat {
  get name(): string { return 'wav' }
  get mimeType(): string { return 'audio/wav' }
  get extensions(): string[] { return ['wav', 'wave'] }

  async canRead(source: Source): Promise<boolean> {
    const reader = Reader.fromSource(source)
    reader.position = 0
    const riff = await reader.readU32BE()
    // Accept both RIFF and RF64
    if (riff !== RIFF_MAGIC && riff !== RF64_MAGIC) return false

    await reader.skip(4) // file size
    const wave = await reader.readU32BE()
    return wave === WAVE_MAGIC
  }

  createDemuxer(source: Source): Demuxer {
    return new WavDemuxer(source)
  }
}

export class WavOutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['pcm'] }
  get name(): string { return 'wav' }
  get mimeType(): string { return 'audio/wav' }
  get extension(): string { return 'wav' }

  createMuxer(target: Target): Muxer {
    return new WavMuxer(target)
  }
}

export class Rf64OutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['pcm'] }
  get name(): string { return 'rf64' }
  get mimeType(): string { return 'audio/wav' }
  get extension(): string { return 'wav' }

  createMuxer(target: Target): Muxer {
    return new Rf64Muxer(target)
  }
}

/**
 * Auto-upgrading WAV output format
 * Automatically switches to RF64 when file exceeds 4GB
 */
export class AutoWavOutputFormat extends OutputFormat {
  get supportedCodecs(): AudioCodec[] { return ['pcm'] }
  get name(): string { return 'wav' }
  get mimeType(): string { return 'audio/wav' }
  get extension(): string { return 'wav' }

  createMuxer(target: Target): Muxer {
    return new AutoWavMuxer(target)
  }
}

export const WAV: WavInputFormat = new WavInputFormat()
export const WAV_OUTPUT: WavOutputFormat = new WavOutputFormat()
export const RF64_OUTPUT: Rf64OutputFormat = new Rf64OutputFormat()
export const AUTO_WAV_OUTPUT: AutoWavOutputFormat = new AutoWavOutputFormat()

export type { WavFormat, RiffChunk, Ds64Chunk }

/**
 * WAV to samples and back, in one synchronous call, beside the demuxer above
 * that reads a Source packet by packet. These live in @ts-audio/core, which
 * reads PCM itself and would otherwise have to depend on this package; they
 * are re-exported here because this is where a reader looks for them.
 */
export { decodeWav, deinterleavePcm, encodeWav, isWav } from '@ts-audio/core'
export type { DecodedAudio, PcmEncoding } from '@ts-audio/core'
