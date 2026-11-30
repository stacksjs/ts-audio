/**
 * Tag writers shared by the containers that carry them.
 *
 * Each one is the inverse of the reader that already exists for its format,
 * field for field, so what a demuxer reads out a muxer can write back.
 */

import type { AudioMetadata } from './types'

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

/**
 * Metadata as Vorbis comment fields, `NAME=value`, in the names the readers
 * look for.
 */
export function metadataToVorbisComments(metadata: AudioMetadata): string[] {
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
  return fields
}

/**
 * A Vorbis comment structure as FLAC stores it: little-endian lengths, the
 * vendor string, then the fields. (An Ogg Vorbis comment header adds a packet
 * type, "vorbis" and a framing bit around this.)
 */
export function encodeVorbisComment(metadata: AudioMetadata, vendor: string = TAG_VENDOR): Uint8Array {
  const vendorBytes = utf8.encode(vendor)
  const fields = metadataToVorbisComments(metadata).map(field => utf8.encode(field))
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
