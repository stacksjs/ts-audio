/**
 * How many samples each packet adds, per codec, without decoding it. Ogg
 * stamps pages with sample counts, so writing one needs these, and reading one
 * needs them to place the packets between the stamps.
 */

// ---------------------------------------------------------------------------
// Opus

const OPUS_FRAME_SAMPLES = [
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960,
  480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
]

/** An Opus packet's duration in its fixed 48 kHz clock, from its TOC byte. */
export function opusPacketDurationSamples(packet: Uint8Array): number {
  if (packet.byteLength === 0)
    throw new TypeError('Opus packet cannot be empty')
  const code = packet[0] & 0b11
  const frameCount = code === 0
    ? 1
    : code === 1 || code === 2
      ? 2
      : packet.byteLength > 1
        ? packet[1] & 0b11_1111
        : 0
  if (frameCount === 0)
    throw new TypeError('Opus code 3 packet is missing a frame count')
  const duration = OPUS_FRAME_SAMPLES[packet[0] >> 3] * frameCount
  if (duration > 5760)
    throw new TypeError('Opus packet duration cannot exceed 120 ms')
  return duration
}

export interface OpusHeadInfo {
  channels: number
  preSkip: number
  inputSampleRate: number
}

/** The fields of an OpusHead packet that the container cares about. */
export function parseOpusHead(packet: Uint8Array): OpusHeadInfo | null {
  if (packet.length < 19 || String.fromCharCode(...packet.subarray(0, 8)) !== 'OpusHead')
    return null
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  return { channels: packet[9], preSkip: view.getUint16(10, true), inputSampleRate: view.getUint32(12, true) }
}

/** An OpusHead for mono or stereo, when a track arrives without one. */
export function makeOpusHead(channels: number, inputSampleRate: number, preSkip = 0): Uint8Array {
  if (channels < 1 || channels > 2)
    throw new Error(`An Opus track of ${channels} channels needs its OpusHead, with its channel mapping, as the track description`)
  const head = new Uint8Array(19)
  head.set([0x4F, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0) // "OpusHead"
  head[8] = 1
  head[9] = channels
  const view = new DataView(head.buffer)
  view.setUint16(10, preSkip, true)
  view.setUint32(12, inputSampleRate, true)
  return head
}

// ---------------------------------------------------------------------------
// Vorbis

export interface VorbisTiming {
  sampleRate: number
  channels: number
  /** The short and long block sizes. */
  blockSizes: [number, number]
  /** Per mode, whether it uses the long block. */
  modeLongBlock: boolean[]
}

/**
 * Whether each mode uses the long block, read from the end of a setup header.
 *
 * The modes are the last thing in the setup header, before a framing bit, and
 * each is 41 bits: a block flag, a window type and a transform type that must
 * both be zero, and a mapping number. Before them sits a six-bit count. Read
 * backwards, a run of zeros in the right places marks each mode; the longest
 * run whose count field agrees is taken. This is how libogg-based tools and
 * ffmpeg do it, since reading forwards means parsing every codebook.
 */
export function vorbisModeBlockFlags(setup: Uint8Array): boolean[] | null {
  const bit = (index: number): number => (setup[index >> 3] >> (index & 7)) & 1
  const bits = (end: number, count: number): number => {
    // The `count` bits ending at `end`, least significant first, as Vorbis packs them.
    let value = 0
    for (let i = 0; i < count; i++) value |= bit(end - count + i) << i
    return value
  }
  // The framing bit is the last bit set; the zeros after it pad the byte.
  let end = setup.length * 8 - 1
  while (end >= 0 && bit(end) === 0) end--
  if (end < 0)
    return null

  let found = 0
  let modes = 0
  let at = end // the bit after the last mode
  while (at - 41 - 6 >= 0 && modes < 64) {
    const mapping = bits(at, 8)
    const transform = bits(at - 8, 16)
    const window = bits(at - 24, 16)
    if (window !== 0 || transform !== 0 || mapping > 63)
      break
    modes++
    at -= 41
    if (bits(at, 6) + 1 === modes)
      found = modes
  }
  if (found === 0)
    return null
  const flags: boolean[] = []
  // Mode 0 is furthest from the end.
  const first = end - found * 41
  for (let i = 0; i < found; i++) flags.push(bit(first + i * 41) === 1)
  return flags
}

/** Block sizes and rate from the identification header; mode flags from the setup header. */
export function vorbisTiming(identification: Uint8Array, setup: Uint8Array): VorbisTiming | null {
  if (identification.length < 30 || identification[0] !== 1)
    return null
  const view = new DataView(identification.buffer, identification.byteOffset, identification.byteLength)
  const sizes = identification[28]
  const modeLongBlock = vorbisModeBlockFlags(setup)
  if (!modeLongBlock)
    return null
  return {
    channels: identification[11],
    sampleRate: view.getUint32(12, true),
    blockSizes: [1 << (sizes & 0x0F), 1 << (sizes >> 4)],
    modeLongBlock,
  }
}

/** The block size an audio packet uses, or 0 for a packet that is not audio. */
export function vorbisPacketBlockSize(packet: Uint8Array, timing: VorbisTiming): number {
  if (packet.length === 0 || (packet[0] & 1) !== 0)
    return 0
  const modeBits = timing.modeLongBlock.length > 1 ? 32 - Math.clz32(timing.modeLongBlock.length - 1) : 0
  let mode = 0
  for (let i = 0; i < modeBits; i++) {
    const index = 1 + i
    if (index >> 3 >= packet.length)
      return 0
    mode |= ((packet[index >> 3] >> (index & 7)) & 1) << i
  }
  const long = timing.modeLongBlock[mode]
  return long === undefined ? 0 : timing.blockSizes[long ? 1 : 0]
}

/**
 * Counts Vorbis samples packet by packet: each one finishes the overlap of the
 * block before it, a quarter of each block. The first gives none.
 */
export class VorbisSampleCounter {
  private previous = 0

  constructor(private readonly timing: VorbisTiming) {}

  next(packet: Uint8Array): number {
    const size = vorbisPacketBlockSize(packet, this.timing)
    if (size === 0)
      return 0
    const samples = this.previous === 0 ? 0 : this.previous / 4 + size / 4
    this.previous = size
    return samples
  }
}

/**
 * Packets joined the way Matroska's CodecPrivate and WebCodecs' Vorbis
 * description do: a count less one, every length but the last in 255-runs,
 * then the packets.
 */
export function xiphLace(packets: Uint8Array[]): Uint8Array {
  const header: number[] = [packets.length - 1]
  for (const packet of packets.slice(0, -1)) {
    let n = packet.length
    while (n >= 255) {
      header.push(255)
      n -= 255
    }
    header.push(n)
  }
  const out = new Uint8Array(header.length + packets.reduce((n, packet) => n + packet.length, 0))
  out.set(header, 0)
  let at = header.length
  for (const packet of packets) {
    out.set(packet, at)
    at += packet.length
  }
  return out
}

/** The inverse of xiphLace, or null when the bytes are not laced. */
export function xiphUnlace(data: Uint8Array): Uint8Array[] | null {
  if (data.length < 1)
    return null
  const count = data[0] + 1
  const lengths: number[] = []
  let at = 1
  for (let i = 0; i < count - 1; i++) {
    let length = 0
    while (at < data.length && data[at] === 255) {
      length += 255
      at++
    }
    if (at >= data.length)
      return null
    length += data[at++]
    lengths.push(length)
  }
  const total = lengths.reduce((n, length) => n + length, 0)
  if (at + total > data.length)
    return null
  const packets: Uint8Array[] = []
  for (const length of lengths) {
    packets.push(data.subarray(at, at + length))
    at += length
  }
  packets.push(data.subarray(at))
  return packets
}

// ---------------------------------------------------------------------------
// FLAC

/** A FLAC frame's block size from its header, or 0 if it is not a frame. */
export function flacFrameBlockSize(frame: Uint8Array): number {
  if (frame.length < 5 || frame[0] !== 0xFF || (frame[1] & 0xFE) !== 0xF8)
    return 0
  const code = frame[2] >> 4
  if (code === 1)
    return 192
  if (code >= 2 && code <= 5)
    return 576 << (code - 2)
  if (code >= 8)
    return 256 << (code - 8)
  if (code !== 6 && code !== 7)
    return 0
  // The size follows the frame or sample number, which is coded like UTF-8.
  const lead = frame[4]
  let numberLength = 1
  if (lead >= 0x80) {
    numberLength = 0
    for (let mask = 0x80; lead & mask; mask >>= 1) numberLength++
  }
  const at = 4 + numberLength
  if (code === 6)
    return at < frame.length ? frame[at] + 1 : 0
  return at + 1 < frame.length ? ((frame[at] << 8) | frame[at + 1]) + 1 : 0
}
