/**
 * ID3 tags, as MP3 files carry them and ADTS streams too: reading v1 and
 * v2.2 to v2.4 into AudioMetadata, and writing a whole v2 tag.
 *
 * Tags are written as ID3v2.3, which every player reads; v2.4 is not
 * universally supported even now. Text is ISO-8859-1 when it is plain ASCII
 * and UTF-16 with a byte order mark otherwise -- the two encodings v2.3 has.
 */

import type { AudioMetadata, ID3v1Tag, ID3v2Frame, ID3v2Tag } from './types'
import { formatReplayGain, formatReplayPeak, PICTURE_TYPES, tagYear } from './tags'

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

/** The length of the ID3v2 tag at `at` in `bytes`, footer and all, or 0 when there is none. */
export function id3v2Length(bytes: Uint8Array, at = 0): number {
  if (at + 10 > bytes.length || bytes[at] !== 0x49 || bytes[at + 1] !== 0x44 || bytes[at + 2] !== 0x33)
    return 0
  const size = ((bytes[at + 6] & 0x7F) << 21) | ((bytes[at + 7] & 0x7F) << 14) | ((bytes[at + 8] & 0x7F) << 7) | (bytes[at + 9] & 0x7F)
  return 10 + size + (bytes[at + 5] & 0x10 ? 10 : 0)
}

/** The ID3v1 tag in the last 128 bytes of `data`, or null when there is none. */
export function parseId3v1(data: Uint8Array): ID3v1Tag | null {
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

/** The ID3v2 tag at the start of `data`, its frames undecoded, or null when there is none or it is cut short. */
export function parseId3v2(data: Uint8Array): ID3v2Tag | null {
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


/** What the tags say, the v2 tag first and the v1 tag filling gaps. */
export function id3ToMetadata(id3v1: ID3v1Tag | null, id3v2: ID3v2Tag | null): AudioMetadata {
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
