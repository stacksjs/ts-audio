# @ts-audio/ogg

> The Ogg container for ts-audio: pages, packets and the codecs inside them.

## Install

```bash
bun add @ts-audio/ogg
```

## Usage

```ts
import { OggInputFormat, parseOggPage } from '@ts-audio/ogg'

const input = new Input({ source, format: new OggInputFormat() })
```

Reads and writes Ogg Opus, Ogg Vorbis and Ogg FLAC, following each codec's
Ogg mapping (RFC 7845 for Opus, the Vorbis I specification, Xiph's Ogg FLAC
mapping):

- **Reading** splits each stream into its headers and its audio, and times
  every packet to the sample from the packets themselves and the page stamps.
  The duration leaves out Opus pre-skip and the end trimming the last page
  records, so it matches the decoded length exactly. A track's
  description is what its decoder needs: OpusHead, the three Vorbis headers
  laced as Matroska and WebCodecs lace them, or FLAC's STREAMINFO.
- **Writing** puts the headers on pages of their own, packs the audio into
  pages of about 4 KB, and stamps each page with the samples at the end of the
  last packet on it. Tags go in the comment header, cover art as
  `METADATA_BLOCK_PICTURE` (Opus, Vorbis) or PICTURE blocks (FLAC). Copies of
  the test files decode to the very same samples, by ts-audio and by libvorbis,
  Apple's Opus decoder and libFLAC.

This package is the container only. The codecs live beside it, in
`@ts-audio/vorbis` and `@ts-audio/opus`, and both read their pages through
`parseOggPage` from here rather than walking the container themselves.
`decodeAudio` in `@ts-audio/core` routes an Ogg file to whichever of them it
needs.

Also here: `OggDemuxer`, `OggMuxer`, `OggOutputFormat`, `OggPager` for packing
packets into pages, `packetsOfStream`, `detectCodec`, `opusPacketDurationSamples`,
`vorbisModeBlockFlags`, `xiphLace` and `xiphUnlace`, `calculateOggCrc`.

## License

MIT
