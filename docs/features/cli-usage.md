# CLI

Installing `@ts-audio/core` globally puts a `ts-audio` command on your path.

```bash
bun add -g @ts-audio/core
ts-audio --help
```

Or without installing: `bunx @ts-audio/core <command>`.

## info

What a file is, and what is in it.

```bash
ts-audio info song.flac
```

```
Format: flac
Duration: 00:02.309

Tracks (1):
  Audio #1: flac
    Sample rate: 44.1 kHz
    Channels: 1 (mono)
    Bit depth: 16-bit
```

| Option | Meaning |
| --- | --- |
| `--json` | the same, as JSON |
| `--verbose` | include metadata |

## metadata

Tags and cover art.

```bash
ts-audio metadata song.mp3
ts-audio metadata album.flac --json
```

## extract

Write the audio track into a file of its own, in the container its codec is
played from: MP3 to `.mp3`, AAC to `.aac`, FLAC to `.flac`, Opus to `.opus`,
Vorbis to `.ogg`, PCM to `.wav`. The packets are copied, not re-encoded.

```bash
ts-audio extract song.ogg                    # song.opus, beside it
ts-audio extract song.mp3 --output frames.raw --raw
```

| Option | Meaning |
| --- | --- |
| `--output <file>` | where to write; by default the input's name with the codec's extension |
| `--raw` | the packets alone, with no container (`<name>.raw` by default) |

It will not write over its input. Where the input already is just the track,
give `--output` to write a copy.

## formats

What is read, written, decoded and encoded. Worth running before assuming
something works:

```bash
ts-audio formats
```

## convert

Converts between containers and codecs. It copies the packets when it can, and
decodes and encodes again when it must.

```bash
ts-audio convert song.mp3 song.flac                  # any input, to lossless
ts-audio convert voice.ogg voice.wav --sample-rate 16000 --channels 1
ts-audio convert in.flac out.wav                     # every sample kept
ts-audio convert in.wav out.wav --start 00:00:10 --end 00:00:20
```

| Option | Meaning |
| --- | --- |
| `--start <time>` | seconds, `MM:SS` or `HH:MM:SS`; seconds may have a fraction |
| `--end <time>` | the same; it must come after `--start` |
| `--sample-rate <rate>` | resample to this rate |
| `--channels <n>` | mix to mono or stereo |
| `--normalize` | raise the loudest sample to full scale |
| `--codec <codec>` | `flac`, `pcm`, or a WAV layout: `pcm_u8`, `pcm_s16le`, `pcm_s24le`, `pcm_s32le` |
| `--verbose` | show progress |

The output's extension says what to write: `.wav`, `.flac`, `.mp3`, `.aac`,
`.ogg` or `.oga`, or `.opus`, which is Ogg holding Opus and nothing else. WAV
and FLAC can be written from anything ts-audio decodes; MP3, AAC and Ogg can
only be copied into, from a source already in that codec.

Options are checked before anything is read: a time or number that is not
one, an end before the start, or an output that is the input, is refused.

What it refuses, and says so:

```
Error: ts-audio has no mp3 encoder, so it cannot convert pcm to mp3. ...
Error: A bitrate does not apply to FLAC, which is lossless
Error: Mixing to 6 channels is not supported; to mono or stereo is
```

See [Conversion](./audio-conversion.md) for when it copies and when it
re-encodes.
