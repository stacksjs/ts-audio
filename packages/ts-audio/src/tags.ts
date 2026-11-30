/**
 * Tag writers shared by the containers that carry them.
 *
 * Each one is the inverse of the reader that already exists for its format,
 * field for field, so what a demuxer reads out a muxer can write back.
 */

import type { AudioMetadata, FlacPicture, VorbisComment } from './types'

const utf8 = new TextEncoder()

/** The vendor string written into Vorbis comment blocks. */
export const TAG_VENDOR = 'ts-audio'

function present(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

/** A gain in dB as tag writers conventionally print it. */
export function formatReplayGain(gain: number): string {
  return `${gain >= 0 ? '+' : ''}${gain.toFixed(2)} dB`
}

/** A peak as tag writers conventionally print it. */
export function formatReplayPeak(peak: number): string {
  return peak.toFixed(6)
}

/** The year a tag should carry: the stated one, else the start of the date. */
export function tagYear(metadata: AudioMetadata): number | undefined {
  if (metadata.year !== undefined)
    return metadata.year
  const match = metadata.date?.match(/^\d{4}/)
  return match ? Number(match[0]) : undefined
}

export interface VorbisCommentOptions {
  /**
   * Carry cover art as METADATA_BLOCK_PICTURE fields, as Ogg does. FLAC keeps
   * pictures in blocks of their own instead. Default false.
   */
  pictures?: boolean
}

/**
 * Metadata as Vorbis comment fields, `NAME=value`, in the names the readers
 * look for.
 */
export function metadataToVorbisComments(metadata: AudioMetadata, options: VorbisCommentOptions = {}): string[] {
  const fields: string[] = []
  const add = (name: string, value: string | number | undefined): void => {
    if (value === undefined || value === '')
      return
    fields.push(`${name}=${value}`)
  }
  add('TITLE', metadata.title)
  add('ARTIST', metadata.artist)
  add('ALBUM', metadata.album)
  add('ALBUMARTIST', metadata.albumArtist)
  add('COMPOSER', metadata.composer)
  add('GENRE', metadata.genre)
  add('DATE', present(metadata.date) ? metadata.date : metadata.year)
  add('TRACKNUMBER', metadata.trackNumber)
  add('TRACKTOTAL', metadata.trackTotal)
  add('DISCNUMBER', metadata.discNumber)
  add('DISCTOTAL', metadata.discTotal)
  add('COMMENT', metadata.comment)
  add('COPYRIGHT', metadata.copyright)
  add('ENCODEDBY', metadata.encodedBy)
  add('ENCODER', metadata.encoder)
  add('ISRC', metadata.isrc)
  add('BPM', metadata.bpm)
  add('LYRICS', metadata.lyrics)
  const gain = metadata.replayGain
  if (gain) {
    if (gain.trackGain !== undefined)
      add('REPLAYGAIN_TRACK_GAIN', formatReplayGain(gain.trackGain))
    if (gain.trackPeak !== undefined)
      add('REPLAYGAIN_TRACK_PEAK', formatReplayPeak(gain.trackPeak))
    if (gain.albumGain !== undefined)
      add('REPLAYGAIN_ALBUM_GAIN', formatReplayGain(gain.albumGain))
    if (gain.albumPeak !== undefined)
      add('REPLAYGAIN_ALBUM_PEAK', formatReplayPeak(gain.albumPeak))
  }
  for (const [name, value] of Object.entries(metadata.custom ?? {})) {
    // A field name is printable ASCII other than '='.
    if (!/^[\x20-\x3C\x3E-\x7D]+$/.test(name))
      throw new Error(`"${name}" cannot be a Vorbis comment name: use printable ASCII without "="`)
    add(name.toUpperCase(), value)
  }
  if (options.pictures) {
    for (const [index, art] of (metadata.coverArt ?? []).entries())
      add('METADATA_BLOCK_PICTURE', toBase64(encodeFlacPicture(art, index === 0 ? PICTURE_FRONT_COVER : PICTURE_OTHER)))
  }
  return fields
}

/**
 * A Vorbis comment structure as FLAC stores it: little-endian lengths, the
 * vendor string, then the fields. (An Ogg Vorbis comment header adds a packet
 * type, "vorbis" and a framing bit around this.)
 */
export function encodeVorbisComment(metadata: AudioMetadata, vendor: string = TAG_VENDOR, options: VorbisCommentOptions = {}): Uint8Array {
  const vendorBytes = utf8.encode(vendor)
  const fields = metadataToVorbisComments(metadata, options).map(field => utf8.encode(field))
  const length = 4 + vendorBytes.length + 4 + fields.reduce((n, field) => n + 4 + field.length, 0)
  const out = new Uint8Array(length)
  const view = new DataView(out.buffer)
  view.setUint32(0, vendorBytes.length, true)
  out.set(vendorBytes, 4)
  let at = 4 + vendorBytes.length
  view.setUint32(at, fields.length, true)
  at += 4
  for (const field of fields) {
    view.setUint32(at, field.length, true)
    out.set(field, at + 4)
    at += 4 + field.length
  }
  return out
}

/** Whether there is anything a Vorbis comment block would carry. */
export function hasVorbisComments(metadata: AudioMetadata): boolean {
  return metadataToVorbisComments(metadata).length > 0
}

/**
 * A RIFF `LIST` chunk of type `INFO`, header included, or null when the
 * metadata has nothing INFO can hold. Values are UTF-8, null-terminated and
 * padded to an even length, which is what the WAV reader expects.
 *
 * INFO has no fields for album artist, composer, disc, lyrics, ReplayGain or
 * cover art; those are left out.
 */
export function encodeRiffInfo(metadata: AudioMetadata): Uint8Array | null {
  const year = tagYear(metadata)
  const entries: [string, string | number | undefined][] = [
    ['INAM', metadata.title],
    ['IART', metadata.artist],
    ['IPRD', metadata.album],
    ['ICMT', metadata.comment],
    ['ICOP', metadata.copyright],
    ['ICRD', present(metadata.date) ? metadata.date : year],
    ['IGNR', metadata.genre],
    ['ITRK', metadata.trackNumber],
    ['ISFT', metadata.encoder],
  ]
  const chunks: Uint8Array[] = []
  for (const [id, value] of entries) {
    if (value === undefined || value === '')
      continue
    const text = utf8.encode(String(value))
    const size = text.length + 1
    const chunk = new Uint8Array(8 + size + (size % 2))
    for (let i = 0; i < 4; i++) chunk[i] = id.charCodeAt(i)
    new DataView(chunk.buffer).setUint32(4, size, true)
    chunk.set(text, 8)
    chunks.push(chunk)
  }
  if (chunks.length === 0)
    return null
  const body = 4 + chunks.reduce((n, chunk) => n + chunk.length, 0)
  const out = new Uint8Array(8 + body)
  out.set([0x4C, 0x49, 0x53, 0x54], 0) // "LIST"
  new DataView(out.buffer).setUint32(4, body, true)
  out.set([0x49, 0x4E, 0x46, 0x4F], 8) // "INFO"
  let at = 12
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

// ---------------------------------------------------------------------------
// Pictures, in FLAC's PICTURE layout -- which Ogg also uses, base64-encoded,
// as a METADATA_BLOCK_PICTURE comment.

export const PICTURE_OTHER = 0
export const PICTURE_FRONT_COVER = 3

/** Picture types by number, for pictures stored without a description. */
export const PICTURE_TYPES: readonly string[] = [
  'Other', 'File icon', 'Other file icon', 'Front cover', 'Back cover',
  'Leaflet', 'Media', 'Lead artist', 'Artist', 'Conductor', 'Band/Orchestra',
  'Composer', 'Lyricist', 'Recording Location', 'During recording', 'During performance',
  'Movie/video screen capture', 'A bright coloured fish', 'Illustration', 'Band/artist logotype',
  'Publisher/Studio logotype',
]

/** A PICTURE body. Width, height and depth are 0: the format allows "unknown". */
export function encodeFlacPicture(art: NonNullable<AudioMetadata['coverArt']>[number], type: number = PICTURE_FRONT_COVER): Uint8Array {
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

/** A PICTURE body, checked against its own lengths. */
export function parseFlacPicture(data: Uint8Array): FlacPicture {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const decoder = new TextDecoder()
  let at = 0
  const take = (length: number): Uint8Array => {
    if (at + length > data.length)
      throw new Error('a picture block is shorter than the lengths inside it')
    const bytes = data.subarray(at, at + length)
    at += length
    return bytes
  }
  const u32 = (): number => {
    take(4)
    return view.getUint32(at - 4, false)
  }
  const type = u32()
  const mimeType = decoder.decode(take(u32()))
  const description = decoder.decode(take(u32()))
  const width = u32()
  const height = u32()
  const colorDepth = u32()
  const colorCount = u32()
  return { type, mimeType, description, width, height, colorDepth, colorCount, data: take(u32()) }
}

function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''))
  return Uint8Array.from(binary, c => c.charCodeAt(0))
}

// ---------------------------------------------------------------------------
// Reading Vorbis comments

/** A Vorbis comment structure: vendor, then `NAME=value` fields. Names are upper-cased. */
export function parseVorbisCommentBody(data: Uint8Array): VorbisComment {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const decoder = new TextDecoder()
  let at = 0
  const field = (): string | null => {
    if (at + 4 > data.length)
      return null
    const length = view.getUint32(at, true)
    if (at + 4 + length > data.length)
      return null
    const text = decoder.decode(data.subarray(at + 4, at + 4 + length))
    at += 4 + length
    return text
  }
  const vendor = field() ?? ''
  const count = at + 4 <= data.length ? view.getUint32(at, true) : 0
  at += 4
  const comments: Record<string, string[]> = {}
  for (let i = 0; i < count; i++) {
    const comment = field()
    if (comment === null)
      break
    const eq = comment.indexOf('=')
    if (eq <= 0)
      continue
    const key = comment.substring(0, eq).toUpperCase()
    ;(comments[key] ??= []).push(comment.substring(eq + 1))
  }
  return { vendor, comments }
}

/** The comment names vorbisCommentToMetadata maps to fields of its own. */
const KNOWN_COMMENTS = new Set([
  'TITLE', 'ARTIST', 'ALBUM', 'ALBUMARTIST', 'COMPOSER', 'GENRE', 'DATE',
  'TRACKNUMBER', 'TRACKTOTAL', 'TOTALTRACKS', 'DISCNUMBER', 'DISCTOTAL', 'TOTALDISCS',
  'COMMENT', 'DESCRIPTION', 'COPYRIGHT', 'ENCODEDBY', 'ENCODER', 'ISRC', 'BPM',
  'LYRICS', 'UNSYNCEDLYRICS', 'REPLAYGAIN_TRACK_GAIN', 'REPLAYGAIN_TRACK_PEAK',
  'REPLAYGAIN_ALBUM_GAIN', 'REPLAYGAIN_ALBUM_PEAK', 'METADATA_BLOCK_PICTURE',
])

/** Vorbis comments as metadata. Unmapped names land in `custom`. */
export function vorbisCommentToMetadata(vc: VorbisComment): AudioMetadata {
  const metadata: AudioMetadata = {}
  const get = (key: string): string | undefined => vc.comments[key]?.[0]
  const int = (text: string | undefined): number | undefined => {
    const value = text === undefined ? Number.NaN : Number.parseInt(text, 10)
    return Number.isNaN(value) ? undefined : value
  }
  const float = (text: string | undefined): number | undefined => {
    const value = text === undefined ? Number.NaN : Number.parseFloat(text.replace(/ dB$/i, ''))
    return Number.isNaN(value) ? undefined : value
  }
  const set = <K extends keyof AudioMetadata>(key: K, value: AudioMetadata[K] | undefined): void => {
    if (value !== undefined && value !== '')
      metadata[key] = value
  }

  set('title', get('TITLE'))
  set('artist', get('ARTIST'))
  set('album', get('ALBUM'))
  set('albumArtist', get('ALBUMARTIST'))
  set('composer', get('COMPOSER'))
  set('genre', get('GENRE'))
  if (get('DATE')) {
    set('year', int(get('DATE')!.substring(0, 4)))
    set('date', get('DATE'))
  }
  set('trackNumber', int(get('TRACKNUMBER')))
  set('trackTotal', int(get('TRACKTOTAL') ?? get('TOTALTRACKS')))
  set('discNumber', int(get('DISCNUMBER')))
  set('discTotal', int(get('DISCTOTAL') ?? get('TOTALDISCS')))
  set('comment', get('COMMENT') ?? get('DESCRIPTION'))
  set('copyright', get('COPYRIGHT'))
  set('encodedBy', get('ENCODEDBY'))
  set('encoder', get('ENCODER'))
  set('isrc', get('ISRC'))
  set('bpm', int(get('BPM')))
  set('lyrics', get('LYRICS') ?? get('UNSYNCEDLYRICS'))

  const gain = {
    trackGain: float(get('REPLAYGAIN_TRACK_GAIN')),
    trackPeak: float(get('REPLAYGAIN_TRACK_PEAK')),
    albumGain: float(get('REPLAYGAIN_ALBUM_GAIN')),
    albumPeak: float(get('REPLAYGAIN_ALBUM_PEAK')),
  }
  if (Object.values(gain).some(value => value !== undefined))
    metadata.replayGain = Object.fromEntries(Object.entries(gain).filter(([, value]) => value !== undefined))

  for (const encoded of vc.comments.METADATA_BLOCK_PICTURE ?? []) {
    try {
      const picture = parseFlacPicture(fromBase64(encoded))
      ;(metadata.coverArt ??= []).push({
        data: picture.data,
        mimeType: picture.mimeType,
        description: picture.description || PICTURE_TYPES[picture.type] || 'Unknown',
      })
    }
    catch {
      // A malformed picture is skipped; the rest of the tags still stand.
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
