import { describe, expect, it } from 'vitest'
import {
  AUDIO_BYTES_PER_SECOND, AudioSliceError, parseWavLayout, planAudioSlice, readChunkAudio, wavFromPcm,
} from '../../server/transcription/audio.js'
import type { ObjectStorage } from '../../server/storage/types.js'
import { mergeChunkSegments, type MergeChunk } from '../../server/transcription/merge.js'
import type { TranscriptSegment } from '../../server/transcription/chunking.js'

/** Canonical Phase 3C artifact: 16 kHz mono s16le PCM in a RIFF/WAVE container. */
function canonicalWav(seconds: number, offsetSamples = 0): Buffer {
  const samples = Math.round(16_000 * seconds)
  const data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) data.writeInt16LE((index + offsetSamples) % 30000, index * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** Storage seam that only ever answers a pinned version and never allows an over-long read. */
function memoryStorage(objects: Map<string, { bytes: Buffer; etag: string }>, reads: { start: number; length: number }[]): ObjectStorage {
  const notSupported = async (): Promise<never> => { throw new Error('not used') }
  return {
    head: async (key: string) => {
      const object = objects.get(key)
      return object ? { size: object.bytes.length, etag: object.etag, contentType: 'audio/wav', checksum: null, metadata: {} } : null
    },
    readStream: async function* (input: { key: string; etag: string; expectedSize: number; range?: { start: number; length: number } }) {
      const object = objects.get(input.key)
      if (!object || object.etag !== input.etag) throw new Error('STORAGE_INTEGRITY_FAILED')
      const start = input.range?.start ?? 0
      const length = input.range?.length ?? object.bytes.length
      if (start + length > object.bytes.length || length !== input.expectedSize) throw new Error('STORAGE_RANGE_INVALID')
      reads.push({ start, length })
      yield object.bytes.subarray(start, start + length)
    },
    readHeader: notSupported, signPut: notSupported, findMultipart: notSupported, createMultipart: notSupported,
    signPart: notSupported, listParts: notSupported, completeMultipart: notSupported, abortMultipart: notSupported,
    delete: notSupported, promote: notSupported, signGet: notSupported,
  } as ObjectStorage
}

describe('canonical WAV layout', () => {
  it('parses the pipeline artifact and rejects containers it never produces', () => {
    const wav = canonicalWav(2)
    const layout = parseWavLayout(wav)
    expect(layout).toMatchObject({ dataOffset: 44, dataLength: wav.length - 44, sampleRate: 16_000, channels: 1, bitsPerSample: 16 })
    // A 48 kHz stereo artifact is not something Phase 3C publishes, so it is refused, not resampled.
    const wrongRate = Buffer.from(wav); wrongRate.writeUInt32LE(48_000, 24)
    expect(() => parseWavLayout(wrongRate)).toThrowError('AUDIO_CONTAINER_INVALID')
    expect(() => parseWavLayout(Buffer.from('not a wav file at all'))).toThrowError('AUDIO_CONTAINER_INVALID')
  })

  it('produces a header whose declared lengths match the payload', () => {
    const pcm = new Uint8Array(3200)
    const wav = Buffer.from(wavFromPcm(pcm))
    const layout = parseWavLayout(wav)
    expect(layout.dataLength).toBe(3200)
    expect(wav.readUInt32LE(4)).toBe(36 + 3200)
  })
})

describe('chunk slicing', () => {
  it('maps a request span onto exact PCM bytes and reports the aligned span', () => {
    const wav = canonicalWav(10)
    const layout = parseWavLayout(wav)
    // 2.5 s .. 5.5 s of a 10 s artifact starting at 0.
    const slice = planAudioSlice(layout, wav.length, 0, 2_500_000, 5_500_000)
    expect(slice.byteStart).toBe(layout.dataOffset + 2.5 * AUDIO_BYTES_PER_SECOND)
    expect(slice.byteLength).toBe(3 * AUDIO_BYTES_PER_SECOND)
    expect(slice.startUs).toBe(2_500_000)
    expect(slice.endUs).toBe(5_500_000)
  })

  it('keeps a non-zero stream start offset instead of rebasing to zero', () => {
    const wav = canonicalWav(6)
    const layout = parseWavLayout(wav)
    // The artifact begins 1.5 s into the source timeline, as an opus stream with start_time does.
    const slice = planAudioSlice(layout, wav.length, 1_500_000, 3_000_000, 4_000_000)
    expect(slice.startUs).toBe(3_000_000)
    expect(slice.endUs).toBe(4_000_000)
    expect(slice.byteStart).toBe(layout.dataOffset + 1.5 * AUDIO_BYTES_PER_SECOND)
  })

  it('refuses a span that starts outside the stored audio instead of reading other audio', () => {
    const wav = canonicalWav(2)
    const layout = parseWavLayout(wav)
    expect(() => planAudioSlice(layout, wav.length, 0, 0, -1)).toThrowError('AUDIO_RANGE_INVALID')
    expect(() => planAudioSlice(layout, wav.length, 0, 6_000_000, 7_000_000)).toThrowError('AUDIO_RANGE_INVALID')
    // A truncated container cannot silently become a successful shorter transcript.
    expect(() => planAudioSlice(layout, 60, 0, 0, 2_000_000)).toThrowError('AUDIO_CONTAINER_INVALID')
  })

  it('reads only the requested bytes and never the whole artifact', async () => {
    const wav = canonicalWav(1800)
    const objects = new Map([['final/a/b/c', { bytes: wav, etag: '"etag"' }]])
    const reads: { start: number; length: number }[] = []
    const audio = await readChunkAudio(memoryStorage(objects, reads), {
      key: 'final/a/b/c', etag: '"etag"', size: wav.length, artifactStartUs: 0,
      requestStartUs: 300_000_000, requestEndUs: 420_000_000, maxBytes: 64 * 1024 * 1024,
    })
    // One small header probe plus exactly the two-minute slice, not the 30-minute artifact.
    expect(reads).toHaveLength(2)
    expect(reads[0]!.length).toBeLessThan(8 * 1024)
    expect(reads[1]!.start).toBe(44 + 300 * AUDIO_BYTES_PER_SECOND)
    expect(reads[1]!.length).toBe(120 * AUDIO_BYTES_PER_SECOND)
    expect(reads[1]!.length).toBeLessThan(wav.length / 10)
    expect(audio.startUs).toBe(300_000_000)
    expect(audio.endUs).toBe(420_000_000)
    // The provider receives a complete container, not a bare PCM blob.
    expect(parseWavLayout(audio.wav).dataLength).toBe(120 * AUDIO_BYTES_PER_SECOND)
  })

  it('rejects a slice that would exceed the provider byte ceiling before reading it', async () => {
    const wav = canonicalWav(30)
    const objects = new Map([['final/a/b/c', { bytes: wav, etag: '"etag"' }]])
    const reads: { start: number; length: number }[] = []
    await expect(readChunkAudio(memoryStorage(objects, reads), {
      key: 'final/a/b/c', etag: '"etag"', size: wav.length, artifactStartUs: 0,
      requestStartUs: 0, requestEndUs: 30_000_000, maxBytes: 1024,
    })).rejects.toBeInstanceOf(AudioSliceError)
    // Only the header probe ran; no audio byte was fetched for a request that could not be sent.
    expect(reads).toHaveLength(1)
  })
})

describe('cross-chunk merge', () => {
  const chunks: MergeChunk[] = [
    { id: 'c0', ordinal: 0, ownedStartUs: 0, ownedEndUs: 1_000_000, requestStartUs: 0, requestEndUs: 1_100_000 },
    { id: 'c1', ordinal: 1, ownedStartUs: 1_000_000, ownedEndUs: 2_000_000, requestStartUs: 900_000, requestEndUs: 2_000_000 },
  ]
  const segment = (startUs: number, endUs: number, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment => ({ startUs, endUs, text, uncertainBoundary: false, ...extra })

  it('gives a boundary phrase to exactly one chunk and drops the duplicate copy', () => {
    // Both chunks were sent the 900 ms .. 1.1 s overlap, so both heard the same words there.
    const result = mergeChunkSegments({
      chunks,
      segmentsByChunk: new Map([['c0', [segment(0, 500_000, 'first')]], ['c1', [segment(950_000, 1_050_000, 'boundary'), segment(1_200_000, 1_800_000, 'second')]]]),
      toleranceUs: 100_000,
    })
    expect(result.segments.map((entry) => entry.text)).toEqual(['first', 'boundary', 'second'])
    expect(result.segments.filter((entry) => entry.text === 'boundary')).toHaveLength(1)
    // Its midpoint (1.0 s) sits on the second chunk's owned span, so that chunk owns it.
    expect(result.segments[1]!.chunkId).toBe('c1')
  })

  it('keeps a boundary word delivered by both chunks only once', () => {
    const result = mergeChunkSegments({
      chunks,
      segmentsByChunk: new Map([
        ['c0', [segment(950_000, 1_050_000, 'boundary')]],
        ['c1', [segment(950_000, 1_050_000, 'boundary')]],
      ]),
      toleranceUs: 100_000,
    })
    expect(result.segments).toHaveLength(1)
  })

  it('retains a boundary phrase when the owning neighbour has no result', () => {
    const result = mergeChunkSegments({ chunks, segmentsByChunk: new Map([
      ['c0', [segment(950_000, 1_050_000, 'must survive')]],
    ]), toleranceUs: 100_000 })
    expect(result.segments.map((entry) => entry.text)).toEqual(['must survive'])
    expect(result.segments[0].uncertainBoundary).toBe(true)
  })

  it('preserves legitimate repeated dialogue at a different time', () => {
    const result = mergeChunkSegments({
      chunks,
      segmentsByChunk: new Map([['c0', [segment(100_000, 400_000, 'thank you')]], ['c1', [segment(1_400_000, 1_700_000, 'Thank  You')]]]),
      toleranceUs: 100_000,
    })
    expect(result.segments.map((entry) => entry.startUs)).toEqual([100_000, 1_400_000])
    expect(result.segments.every((entry) => !entry.uncertainBoundary)).toBe(true)
  })

  it('flags an ambiguous same-text overlap instead of guessing a boundary', () => {
    const result = mergeChunkSegments({
      chunks,
      segmentsByChunk: new Map([['c0', [segment(0, 1_000_000, 'overlap'), segment(500_000, 900_000, 'overlap')]]]),
      toleranceUs: 0,
    })
    expect(result.segments).toHaveLength(2)
    expect(result.segments[1]!.uncertainBoundary).toBe(true)
    expect(result.uncertain).toBe(true)
  })

  it('orders chunks deterministically and reports chunks that produced nothing', () => {
    const result = mergeChunkSegments({
      chunks: [chunks[1]!, chunks[0]!],
      segmentsByChunk: new Map([['c1', [segment(1_200_000, 1_500_000, 'later')]]]),
      toleranceUs: 100_000,
    })
    expect(result.segments.map((entry) => entry.text)).toEqual(['later'])
    expect(result.emptyChunkIds).toEqual(['c0'])
    expect(result.uncertain).toBe(true)
  })

  it('never places text outside the audio a chunk was actually sent', () => {
    const result = mergeChunkSegments({
      chunks: [chunks[0]!],
      // A provider that reports a span beyond the audio it received is trimmed to that audio.
      segmentsByChunk: new Map([['c0', [segment(100_000, 1_200_000, 'overrun')]]]),
      toleranceUs: 100_000,
    })
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0]!.startUs).toBe(100_000)
    expect(result.segments[0]!.endUs).toBe(1_100_000)
  })

  it('keeps provider word timestamps only when they stay inside the kept span', () => {
    const result = mergeChunkSegments({
      chunks: [chunks[0]!],
      segmentsByChunk: new Map([['c0', [segment(100_000, 1_200_000, 'words', { words: [{ startUs: 100_000, endUs: 400_000, text: 'kept' }, { startUs: 1_150_000, endUs: 1_190_000, text: 'trimmed' }] })]]]),
      toleranceUs: 0,
    })
    expect(result.segments[0]!.endUs).toBe(1_100_000)
    expect(result.segments[0]!.words?.map((word) => word.text)).toEqual(['kept'])
  })

  it('is deterministic across input order', () => {
    const first = mergeChunkSegments({
      chunks,
      segmentsByChunk: new Map([['c0', [segment(0, 500_000, 'a')]], ['c1', [segment(1_200_000, 1_800_000, 'b')]]]),
      toleranceUs: 100_000,
    })
    const second = mergeChunkSegments({
      chunks: [...chunks].reverse(),
      segmentsByChunk: new Map([['c1', [segment(1_200_000, 1_800_000, 'b')]], ['c0', [segment(0, 500_000, 'a')]]]),
      toleranceUs: 100_000,
    })
    expect(second.segments.map((entry) => [entry.text, entry.startUs])).toEqual(first.segments.map((entry) => [entry.text, entry.startUs]))
  })
})
