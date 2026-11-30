/**
 * Ogg pages: the CRC, reading one, and packing packets into them.
 *
 * A page carries up to 255 lacing values, each a segment of 0 to 255 bytes. A
 * packet is a run of 255-byte segments ended by a shorter one -- so a packet
 * whose length is a multiple of 255 ends with a zero-length segment, which is
 * easy to forget and makes the packet run on into the next one.
 */

export const OGG_MAGIC = 0x4F676753 // "OggS"
export const HEADER_TYPE_CONTINUATION = 0x01
export const HEADER_TYPE_BOS = 0x02
export const HEADER_TYPE_EOS = 0x04
/** "No packet ends on this page." */
export const NO_GRANULE = -1n

export interface OggPage {
  version: number
  headerType: number
  granulePosition: bigint
  serialNumber: number
  pageSequence: number
  checksum: number
  segmentCount: number
  segmentTable: number[]
  data: Uint8Array
  offset: number
}

function createOggCrcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++)
      r = (r & 0x80000000) ? ((r << 1) ^ 0x04C11DB7) : (r << 1)
    table[i] = r >>> 0
  }
  return table
}

const OGG_CRC_TABLE = createOggCrcTable()

/** Ogg's CRC-32: polynomial 0x04C11DB7, no reflection, zero start and end. */
export function calculateOggCrc(data: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < data.length; i++)
    crc = ((crc << 8) ^ OGG_CRC_TABLE[(crc >>> 24) ^ data[i]]) >>> 0
  return crc
}

/** The page at `offset`, or null when there is not a whole one there. */
export function parseOggPage(data: Uint8Array, offset: number): OggPage | null {
  if (offset + 27 > data.length)
    return null
  const view = new DataView(data.buffer, data.byteOffset + offset, data.byteLength - offset)
  if (view.getUint32(0, false) !== OGG_MAGIC)
    return null
  const segmentCount = view.getUint8(26)
  if (offset + 27 + segmentCount > data.length)
    return null
  const segmentTable: number[] = []
  let size = 0
  for (let i = 0; i < segmentCount; i++) {
    segmentTable.push(data[offset + 27 + i])
    size += data[offset + 27 + i]
  }
  const start = offset + 27 + segmentCount
  if (start + size > data.length)
    return null
  return {
    version: view.getUint8(4),
    headerType: view.getUint8(5),
    granulePosition: view.getBigInt64(6, true),
    serialNumber: view.getUint32(14, true),
    pageSequence: view.getUint32(18, true),
    checksum: view.getUint32(22, true),
    segmentCount,
    segmentTable,
    data: data.subarray(start, start + size),
    offset,
  }
}

/** Whether a page's stored CRC matches its contents. */
export function oggPageCrcMatches(page: Uint8Array): boolean {
  if (page.length < 27)
    return false
  const stored = new DataView(page.buffer, page.byteOffset, page.byteLength).getUint32(22, true)
  const copy = page.slice()
  copy.fill(0, 22, 26)
  return calculateOggCrc(copy) === stored
}

/** About what libogg aims for: big enough to keep overhead under 1%, small enough to seek well. */
const TARGET_PAGE_BODY = 4096

/**
 * Packs one logical stream's packets into pages. Each packet is given the
 * granule position at its end; a page takes the granule of the last packet
 * that ends on it.
 */
export class OggPager {
  private sequence = 0
  private segments: number[] = []
  private body: Uint8Array[] = []
  private bodyLength = 0
  private granule = NO_GRANULE
  /** Whether any packet has ended on the page being filled. */
  private completed = false
  /** Whether the page being filled starts partway through a packet. */
  private continued = false
  private readonly pages: Uint8Array[] = []

  constructor(private readonly serialNumber: number) {}

  /**
   * Adds a packet. `flush` ends the page right after it, as the codec
   * mappings require after their headers.
   */
  add(packet: Uint8Array, granule: bigint, flush = false): void {
    let at = 0
    // floor(n / 255) full segments and one short one, which may be empty.
    const segmentCount = Math.floor(packet.length / 255) + 1
    for (let i = 0; i < segmentCount; i++) {
      if (this.segments.length === 255)
        this.emit(false)
      const length = Math.min(255, packet.length - at)
      this.segments.push(length)
      this.body.push(packet.subarray(at, at + length))
      this.bodyLength += length
      at += length
    }
    this.granule = granule
    this.completed = true
    if (flush || this.bodyLength >= TARGET_PAGE_BODY)
      this.emit(false)
  }

  /** The finished pages; the last carries end of stream. */
  finish(): Uint8Array[] {
    if (this.segments.length > 0 || this.pages.length === 0)
      this.emit(true)
    else
      this.markLastAsEnd()
    return this.pages
  }

  private emit(last: boolean): void {
    const page = new Uint8Array(27 + this.segments.length + this.bodyLength)
    const view = new DataView(page.buffer)
    view.setUint32(0, OGG_MAGIC, false)
    page[4] = 0
    page[5] = (this.continued ? HEADER_TYPE_CONTINUATION : 0)
      | (this.sequence === 0 ? HEADER_TYPE_BOS : 0)
      | (last ? HEADER_TYPE_EOS : 0)
    // A page's granule is that of the last packet to end on it; a page on
    // which none ends -- the middle of a long packet -- has none.
    view.setBigInt64(6, this.completed ? this.granule : NO_GRANULE, true)
    view.setUint32(14, this.serialNumber, true)
    view.setUint32(18, this.sequence++, true)
    page[26] = this.segments.length
    page.set(this.segments, 27)
    let at = 27 + this.segments.length
    for (const part of this.body) {
      page.set(part, at)
      at += part.length
    }
    view.setUint32(22, calculateOggCrc(page), true)
    this.pages.push(page)

    // The next page continues a packet if this one stopped inside it.
    this.continued = this.segments.length > 0 && this.segments[this.segments.length - 1] === 255
    this.completed = false
    this.segments = []
    this.body = []
    this.bodyLength = 0
  }

  /** Sets EOS on the page already written, and redoes its CRC. */
  private markLastAsEnd(): void {
    const page = this.pages[this.pages.length - 1]
    page[5] |= HEADER_TYPE_EOS
    page.fill(0, 22, 26)
    new DataView(page.buffer).setUint32(22, calculateOggCrc(page), true)
  }
}

/** Splits pages' segments back into packets, noting which page each ended on. */
export interface OggPacketRead {
  data: Uint8Array
  /** The granule of the page this packet ended on, if it was the last to end there. */
  pageGranule: bigint | null
  /** Index of the page it ended on. */
  pageIndex: number
}

export function packetsOfStream(pages: OggPage[]): OggPacketRead[] {
  const packets: OggPacketRead[] = []
  let parts: Uint8Array[] = []
  pages.forEach((page, pageIndex) => {
    let at = 0
    let lastOnPage = -1
    for (const size of page.segmentTable) {
      parts.push(page.data.subarray(at, at + size))
      at += size
      if (size === 255)
        continue
      packets.push({ data: concatenate(parts), pageGranule: null, pageIndex })
      parts = []
      lastOnPage = packets.length - 1
    }
    if (lastOnPage >= 0 && page.granulePosition !== NO_GRANULE)
      packets[lastOnPage].pageGranule = page.granulePosition
  })
  return packets
}

export function concatenate(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1)
    return parts[0]
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
