# Metadata

Every container's tags are read into one shape, so the same code works whatever
the file is.

## Reading

```ts
import { createInput } from '@ts-audio/core'

const input = createInput('song.mp3')
const metadata = await input.getMetadata()
await input.close()

console.log(metadata.title, metadata.artist, metadata.album, metadata.year)
```

Or from the CLI:

```bash
ts-audio metadata song.mp3
ts-audio metadata album.flac --json
```

## The shape

`AudioMetadata` covers the fields the formats agree on:

```ts
interface AudioMetadata {
  title?: string
  artist?: string
  album?: string
  albumArtist?: string
  composer?: string
  genre?: string
  year?: number
  trackNumber?: number
  trackTotal?: number
  discNumber?: number
  discTotal?: number
  comment?: string
  lyrics?: string
  copyright?: string
  encodedBy?: string
  encoder?: string
  date?: string
  isrc?: string
  bpm?: number
  replayGain?: {
    trackGain?: number
    trackPeak?: number
    albumGain?: number
    albumPeak?: number
  }
  coverArt?: { data: Uint8Array, mimeType: string, description?: string }[]
  custom?: Record<string, string>
}
```

Vorbis comments and ID3 `TXXX` frames that do not map onto a named field land
in `custom`, so a FLAC or MP3 copy carries them across.

## Where it comes from

| Container | Source |
| --- | --- |
| MP3 | ID3v2 frames, falling back to ID3v1 |
| FLAC | Vorbis comments, plus PICTURE blocks for cover art |
| Ogg | Vorbis comments from the comment header, with `METADATA_BLOCK_PICTURE` cover art (FLAC in Ogg: PICTURE blocks) |
| WAV | the `LIST`/`INFO` chunk, where present |

The lower-level pieces are exported too, if you want the raw tags:
`parseVorbisCommentBody`, `vorbisCommentToMetadata` and `parseFlacPicture` from
`@ts-audio/core` (FLAC and Ogg both read through them), and the ID3 types from
`@ts-audio/mp3`.

## Cover art

```ts
const [picture] = metadata.coverArt ?? []
if (picture)
  await Bun.write(`cover.${picture.mimeType.split('/')[1]}`, picture.data)
```

## Writing

A conversion carries the source's tags to the output, whether it copies the
packets or re-encodes. Tags set on the output first win over the source's, so
retagging and converting are one step. A re-encode leaves out the source's
`encoder`, which would no longer be true:

```ts
import { Conversion, createInput, Output } from '@ts-audio/core'
import { FlacOutputFormat } from '@ts-audio/flac'

const output = new Output({ format: new FlacOutputFormat() })
output.setMetadata({ title: 'Renamed', trackNumber: 3, trackTotal: 12 })

const conversion = await Conversion.init({ input: createInput('song.mp3'), output })
const flac = await conversion.execute() // the source's tags, with title and track replaced
await conversion.close()
```

The encoders take tags directly as well:

```ts
import { encodeWav } from '@ts-audio/core'
import { encodeFlac } from '@ts-audio/flac'

const flac = encodeFlac(channels, { sampleRate: 44100, metadata: { title: 'Take 2' } })
const wav = encodeWav(channels, 44100, { metadata: { title: 'Take 2' } })
```

What each container is written with:

| Container | Written as | Holds |
| --- | --- | --- |
| MP3 | an ID3v2.3 tag ahead of the frames | every field; ReplayGain and `custom` as `TXXX` frames, cover art as `APIC` |
| AAC (ADTS) | the same ID3v2.3 tag, ahead of the frames, as ffmpeg writes one and HLS segments carry one | every field, as MP3 |
| FLAC | a `VORBIS_COMMENT` block, and one `PICTURE` block per image | every field |
| Ogg | the comment header (`OpusTags`, or Vorbis's), cover art as `METADATA_BLOCK_PICTURE`; in Ogg FLAC, a comment block and PICTURE blocks | every field |
| WAV | a `LIST`/`INFO` chunk ahead of `data` | title, artist, album, comment, copyright, date, genre, track number and encoder only — INFO has no place for the rest, and they are left out |

Two things to know:

- **WAV text is UTF-8.** INFO predates Unicode and says nothing about its
  encoding. UTF-8 is what most tools write and what ts-audio reads, but some
  readers — macOS Spotlight among them — take it for a single-byte code page,
  so accented or non-Latin text shows garbled there. ASCII reads the same
  everywhere.
- **An ADTS tag is a convention, not part of the format.** ffmpeg, Apple's
  tools and HLS read and write it, but a player that expects bare frames may
  not.

MP3 text is written as ISO-8859-1 when it is plain ASCII and as UTF-16
otherwise, the two encodings ID3v2.3 has; v2.3 rather than v2.4 because every
player reads it. Its date frame holds a year, so a full `date` becomes `year`.
