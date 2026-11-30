/**
 * The metadata section of a FLAC file: "fLaC", STREAMINFO, then the tags as a
 * VORBIS_COMMENT block and one PICTURE block per piece of cover art.
 */

import type { AudioMetadata } from '@ts-audio/core'
import { encodeVorbisComment, hasVorbisComments } from '@ts-audio/core'

const BLOCK_STREAMINFO = 0
const BLOCK_VORBIS_COMMENT = 4
const BLOCK_PICTURE = 6
/** A block's length is a 24-bit field. */
const MAX_BLOCK_LENGTH = 0xFFFFFF
const PICTURE_FRONT_COVER = 3
const PICTURE_OTHER = 0

const utf8 = new TextEncoder()

/** A PICTURE block body. Width, height and depth are 0: the format allows "unknown". */
function encodePicture(art: NonNullable<AudioMetadata['coverArt']>[number], type: number): Uint8Array {
  const mime = utf8.encode(art.mimeType)
  const description = utf8.encode(art.description ?? '')
  const out = new Uint8Array(4 + 4 + mime.length + 4 + description.length + 16 + 4 + art.data.length)
  const view = new DataView(out.buffer)
  let at = 0
  view.setUint32(at, type, false)
  at += 4
  view.setUint32(at, mime.length, false)
  out.set(mime, at + 4)
  at += 4 + mime.length
  view.setUint32(at, description.length, false)
  out.set(description, at + 4)
  at += 4 + description.length
  at += 16 // width, height, colour depth, colour count
  view.setUint32(at, art.data.length, false)
  out.set(art.data, at + 4)
  return out
}

/**
 * The whole metadata section. STREAMINFO is 34 bytes; every block but the
 * last has its "last block" flag clear.
 */
export function flacMetadataSection(streamInfo: Uint8Array, metadata: AudioMetadata = {}): Uint8Array {
  const blocks: { type: number, body: Uint8Array }[] = [{ type: BLOCK_STREAMINFO, body: streamInfo }]
  if (hasVorbisComments(metadata))
    blocks.push({ type: BLOCK_VORBIS_COMMENT, body: encodeVorbisComment(metadata) })
  for (const [index, art] of (metadata.coverArt ?? []).entries())
    blocks.push({ type: BLOCK_PICTURE, body: encodePicture(art, index === 0 ? PICTURE_FRONT_COVER : PICTURE_OTHER) })

  for (const block of blocks) {
    if (block.body.length > MAX_BLOCK_LENGTH)
      throw new Error(`a FLAC metadata block holds at most ${MAX_BLOCK_LENGTH} bytes; this one is ${block.body.length} (is the cover art too large?)`)
  }

  const out = new Uint8Array(4 + blocks.reduce((n, block) => n + 4 + block.body.length, 0))
  out.set([0x66, 0x4C, 0x61, 0x43], 0) // "fLaC"
  let at = 4
  blocks.forEach((block, index) => {
    const length = block.body.length
    out[at] = (index === blocks.length - 1 ? 0x80 : 0) | block.type
    out[at + 1] = (length >> 16) & 0xFF
    out[at + 2] = (length >> 8) & 0xFF
    out[at + 3] = length & 0xFF
    out.set(block.body, at + 4)
    at += 4 + length
  })
  return out
}
