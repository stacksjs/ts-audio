/**
 * ID3v2 frames past plain text: writing a whole tag, and reading the frames
 * whose bodies have more than one field (COMM, USLT, TXXX, APIC).
 *
 * Tags are written as ID3v2.3, which every player reads; v2.4 is not
 * universally supported even now. Text is ISO-8859-1 when it is plain ASCII
 * and UTF-16 with a byte order mark otherwise -- the two encodings v2.3 has.
 */

import type { AudioMetadata } from '@ts-audio/core'
import { formatReplayGain, formatReplayPeak, tagYear } from '@ts-audio/core'

const ENCODING_LATIN1 = 0
const ENCODING_UTF16 = 1
const ENCODING_UTF16BE = 2
const PICTURE_FRONT_COVER = 3
const PICTURE_OTHER = 0
/** The tag size is a 28-bit synchsafe number. */
const MAX_TAG_SIZE = 2 ** 28 - 1

// ---------------------------------------------------------------------------
// Reading

/** Text in one of ID3v2's four encodings. */
export function decodeId3Text(bytes: Uint8Array, encoding: number): string {
  switch (encoding) {
    case ENCODING_LATIN1: {
      // Real ISO-8859-1: TextDecoder's "iso-8859-1" is windows-1252, which
      // reads 0x80-0x9F differently.
      let text = ''
      for (const byte of bytes) text += String.fromCharCode(byte)
      return text
    }
    case ENCODING_UTF16:
      // The decoder honours the byte order mark, whichever way round it is.
      return new TextDecoder('utf-16').decode(bytes)
    case ENCODING_UTF16BE:
      return new TextDecoder('utf-16be').decode(bytes)
    default:
      return new TextDecoder('utf-8').decode(bytes)
  }
}

/** A null-terminated string at `start`, and where the bytes after it begin. */
export function readTerminated(data: Uint8Array, start: number, encoding: number): [string, number] {
  const wide = encoding === ENCODING_UTF16 || encoding === ENCODING_UTF16BE
  let end = start
  if (wide) {
    while (end + 1 < data.length && (data[end] !== 0 || data[end + 1] !== 0)) end += 2
    return [decodeId3Text(data.subarray(start, end), encoding), Math.min(end + 2, data.length)]
  }
  while (end < data.length && data[end] !== 0) end++
  return [decodeId3Text(data.subarray(start, end), encoding), Math.min(end + 1, data.length)]
}

/** COMM and USLT: encoding, language, description, text. */
export function parseId3CommentFrame(data: Uint8Array): { description: string, text: string } {
  if (data.length < 4)
    return { description: '', text: '' }
  const encoding = data[0]
  const [description, next] = readTerminated(data, 4, encoding)
  const text = decodeId3Text(data.subarray(next), encoding).replace(/\0+$/, '')
  return { description, text }
}

/** TXXX: encoding, description, value. */
export function parseId3UserTextFrame(data: Uint8Array): { description: string, value: string } {
  if (data.length < 1)
    return { description: '', value: '' }
  const encoding = data[0]
  const [description, next] = readTerminated(data, 1, encoding)
  const value = decodeId3Text(data.subarray(next), encoding).replace(/\0+$/, '')
  return { description, value }
}

/** APIC (v2.3/2.4) or PIC (v2.2): the picture and what it is. */
export function parseId3PictureFrame(data: Uint8Array, v22: boolean): { mimeType: string, type: number, description: string, data: Uint8Array } | null {
  if (data.length < 2)
    return null
  const encoding = data[0]
  let at = 1
  let mimeType: string
  if (v22) {
    // A three-letter image format instead of a MIME type.
    const format = decodeId3Text(data.subarray(1, 4), ENCODING_LATIN1).toLowerCase()
    mimeType = format === 'jpg' ? 'image/jpeg' : `image/${format}`
    at = 4
  }
  else {
    const [mime, next] = readTerminated(data, 1, ENCODING_LATIN1)
    mimeType = mime || 'image/'
    at = next
  }
  if (at >= data.length)
    return null
  const type = data[at]
  const [description, next] = readTerminated(data, at + 1, encoding)
  return { mimeType, type, description, data: data.subarray(next) }
}

// ---------------------------------------------------------------------------
// Writing

function isAscii(text: string): boolean {
  return /^[\x00-\x7F]*$/.test(text)
}

/** The encoding that can carry every one of these strings. */
function encodingFor(...texts: string[]): number {
  return texts.every(isAscii) ? ENCODING_LATIN1 : ENCODING_UTF16
}

function encodeText(text: string, encoding: number, terminate: boolean): Uint8Array {
  if (encoding === ENCODING_LATIN1) {
    const out = new Uint8Array(text.length + (terminate ? 1 : 0))
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
    return out
  }
  // UTF-16 little-endian, with its byte order mark.
  const out = new Uint8Array(2 + text.length * 2 + (terminate ? 2 : 0))
  out[0] = 0xFF
  out[1] = 0xFE
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    out[2 + i * 2] = unit & 0xFF
    out[3 + i * 2] = unit >> 8
  }
  return out
}

function concat(parts: (Uint8Array | number[])[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function textFrame(text: string): Uint8Array {
  const encoding = encodingFor(text)
  return concat([[encoding], encodeText(text, encoding, false)])
}

/** COMM and USLT share a layout. The description is left empty. */
function commentFrame(text: string): Uint8Array {
  const encoding = encodingFor(text)
  return concat([[encoding], [0x65, 0x6E, 0x67] /* "eng" */, encodeText('', encoding, true), encodeText(text, encoding, false)])
}

function userTextFrame(description: string, value: string): Uint8Array {
  const encoding = encodingFor(description, value)
  return concat([[encoding], encodeText(description, encoding, true), encodeText(value, encoding, false)])
}

function pictureFrame(art: NonNullable<AudioMetadata['coverArt']>[number], type: number): Uint8Array {
  const description = art.description ?? ''
  const encoding = encodingFor(description)
  if (!isAscii(art.mimeType))
    throw new Error(`"${art.mimeType}" is not a MIME type ID3 can store`)
  return concat([[encoding], encodeText(art.mimeType, ENCODING_LATIN1, true), [type], encodeText(description, encoding, true), art.data])
}

/** "3" or "3/12", as TRCK and TPOS put it. */
function position(number: number | undefined, total: number | undefined): string | undefined {
  if (number === undefined)
    return undefined
  return total === undefined ? String(number) : `${number}/${total}`
}

/**
 * Metadata as a complete ID3v2.3 tag, header included, or null when there is
 * nothing to write. The fields are the ones the MP3 reader maps back.
 */
export function encodeId3v2(metadata: AudioMetadata): Uint8Array | null {
  const frames: [string, Uint8Array][] = []
  const text = (id: string, value: string | number | undefined): void => {
    if (value === undefined || value === '')
      return
    frames.push([id, textFrame(String(value))])
  }

  text('TIT2', metadata.title)
  text('TPE1', metadata.artist)
  text('TALB', metadata.album)
  text('TPE2', metadata.albumArtist)
  text('TCOM', metadata.composer)
  text('TCON', metadata.genre)
  const year = tagYear(metadata)
  text('TYER', year === undefined ? undefined : String(year).padStart(4, '0'))
  text('TRCK', position(metadata.trackNumber, metadata.trackTotal))
  text('TPOS', position(metadata.discNumber, metadata.discTotal))
  text('TCOP', metadata.copyright)
  text('TENC', metadata.encodedBy)
  text('TSSE', metadata.encoder)
  text('TBPM', metadata.bpm)
  text('TSRC', metadata.isrc)
  if (metadata.comment)
    frames.push(['COMM', commentFrame(metadata.comment)])
  if (metadata.lyrics)
    frames.push(['USLT', commentFrame(metadata.lyrics)])

  // ReplayGain has no frame of its own; these TXXX names are what foobar2000,
  // mp3gain and the rest write and read.
  const gain = metadata.replayGain
  if (gain?.trackGain !== undefined)
    frames.push(['TXXX', userTextFrame('REPLAYGAIN_TRACK_GAIN', formatReplayGain(gain.trackGain))])
  if (gain?.trackPeak !== undefined)
    frames.push(['TXXX', userTextFrame('REPLAYGAIN_TRACK_PEAK', formatReplayPeak(gain.trackPeak))])
  if (gain?.albumGain !== undefined)
    frames.push(['TXXX', userTextFrame('REPLAYGAIN_ALBUM_GAIN', formatReplayGain(gain.albumGain))])
  if (gain?.albumPeak !== undefined)
    frames.push(['TXXX', userTextFrame('REPLAYGAIN_ALBUM_PEAK', formatReplayPeak(gain.albumPeak))])
  for (const [name, value] of Object.entries(metadata.custom ?? {})) {
    if (value !== '')
      frames.push(['TXXX', userTextFrame(name, value)])
  }

  for (const [index, art] of (metadata.coverArt ?? []).entries())
    frames.push(['APIC', pictureFrame(art, index === 0 ? PICTURE_FRONT_COVER : PICTURE_OTHER)])

  if (frames.length === 0)
    return null

  const size = frames.reduce((n, [, body]) => n + 10 + body.length, 0)
  if (size > MAX_TAG_SIZE)
    throw new Error(`an ID3v2 tag holds at most ${MAX_TAG_SIZE} bytes; this one would be ${size} (is the cover art too large?)`)

  const out = new Uint8Array(10 + size)
  out.set([0x49, 0x44, 0x33, 3, 0, 0], 0) // "ID3", version 2.3.0, no flags
  // The tag size is synchsafe: seven bits to a byte.
  out[6] = (size >> 21) & 0x7F
  out[7] = (size >> 14) & 0x7F
  out[8] = (size >> 7) & 0x7F
  out[9] = size & 0x7F
  const view = new DataView(out.buffer)
  let at = 10
  for (const [id, body] of frames) {
    for (let i = 0; i < 4; i++) out[at + i] = id.charCodeAt(i)
    // In v2.3, unlike v2.4, a frame's size is a plain 32-bit number.
    view.setUint32(at + 4, body.length, false)
    out.set(body, at + 10)
    at += 10 + body.length
  }
  return out
}
