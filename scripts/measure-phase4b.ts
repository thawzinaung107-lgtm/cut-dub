/**
 * Phase 4B local measurements: chunk planning, PCM slicing, cross-chunk merge and export rendering.
 *
 * These are local elapsed-time measurements on synthetic canonical audio. They say nothing about
 * provider latency, transcription accuracy or production capacity, and no network call is made.
 *
 *   npx tsx scripts/measure-phase4b.ts
 */
import { cpus } from 'node:os'
import { performance } from 'node:perf_hooks'
import { AUDIO_BYTES_PER_SECOND, parseWavLayout, planAudioSlice, readChunkAudio } from '../server/transcription/audio.js'
import { planAudioChunks, type TranscriptSegment } from '../server/transcription/chunking.js'
import { mergeChunkSegments, type MergeChunk, type MergeInput } from '../server/transcription/merge.js'
import { prepareTranscriptCues, renderSrt, renderVtt, renderPlainText, buildTranscriptJsonDocument, type TranscriptCue, type TranscriptExportInput } from '../server/transcription/export.js'
import type { ObjectStorage, StreamRequest } from '../server/storage/types.js'

interface StorageReadRange { readonly start: number; readonly length: number }
interface CountingStorage { readonly storage: ObjectStorage; readonly reads: () => readonly StorageReadRange[] }
type MeasurementOperation<T> = () => T | Promise<T>
type ChunkReadRequest = Parameters<typeof readChunkAudio>[1]
type BenchmarkCase = readonly [label: string, seconds: number]

function canonicalWav(seconds: number): Buffer {
  // Silence is sufficient: slicing measures byte movement, not signal generation or speech quality.
  const dataLength = Math.round(16_000 * seconds) * 2
  const wav = Buffer.alloc(44 + dataLength)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataLength, 4); wav.write('WAVE', 8)
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(dataLength, 40)
  return wav
}

/** Counts only what the reader actually moved, so no byte count here is inferred. */
function countingStorage(bytes: Buffer): CountingStorage {
  const reads: StorageReadRange[] = []
  const notSupported = async (): Promise<never> => { throw new Error('not used') }
  const storage: ObjectStorage = {
    head: async () => ({ size: bytes.length, etag: '"etag"', contentType: 'audio/wav', checksum: null, metadata: {} }),
    readStream: async function* (input: StreamRequest) {
      const start = input.range?.start ?? 0
      const length = input.range?.length ?? bytes.length
      const part = bytes.subarray(start, start + length)
      reads.push({ start, length: part.byteLength })
      yield part
    },
    readHeader: notSupported, signPut: notSupported, findMultipart: notSupported, createMultipart: notSupported,
    signPart: notSupported, listParts: notSupported, completeMultipart: notSupported, abortMultipart: notSupported,
    delete: notSupported, promote: notSupported, signGet: notSupported,
  }
  return { storage, reads: () => reads }
}

function stats(label: string, samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]!
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!
  console.log(`${label.padEnd(48)} median ${median.toFixed(2)} ms   p95 ${p95.toFixed(2)} ms   (n=${samples.length})`)
  return median
}

async function time<T>(label: string, runs: number, operation: MeasurementOperation<T>): Promise<number> {
  await operation()
  const samples: number[] = []
  for (let index = 0; index < runs; index += 1) {
    const started = performance.now()
    await operation()
    samples.push(performance.now() - started)
  }
  return stats(label, samples)
}

const MiB = 1024 * 1024
console.log(`host: ${process.platform} ${process.arch}, node ${process.versions.node}, ${cpus().length} cpus`)
console.log(`canonical audio: 16 kHz mono s16le = ${AUDIO_BYTES_PER_SECOND} bytes/s\n`)

console.log('--- chunk planning (300 s target, 1.5 s overlap, permissive provider) ---')
const cases: readonly BenchmarkCase[] = [['30 s', 30], ['5 min', 300], ['15 min', 900], ['90 min', 5400]]
for (const [label, seconds] of cases) {
  const plan = planAudioChunks({ sourceDurationUs: seconds * 1_000_000, sourceStartUs: 0, sourceSizeBytes: seconds * AUDIO_BYTES_PER_SECOND, audioFormat: { mimeType: 'audio/wav' }, checksumSeed: 'benchmark' })
  console.log(`${label.padEnd(12)} chunks=${String(plan.length).padStart(3)}  pcm=${(plan.reduce((total, chunk) => total + chunk.requestDurationUs, 0) / 1e6).toFixed(0)} s requested  first=${plan[0]!.requestStartUs}..${plan[0]!.requestEndUs}`)
}
await time('plan a 90-minute source', 20, () => planAudioChunks({ sourceDurationUs: 5400 * 1_000_000, sourceSizeBytes: 5400 * AUDIO_BYTES_PER_SECOND, audioFormat: { mimeType: 'audio/wav' }, checksumSeed: 'benchmark' }))
await time('plan under a 10-minute provider ceiling', 20, () => planAudioChunks({ sourceDurationUs: 5400 * 1_000_000, sourceSizeBytes: 5400 * AUDIO_BYTES_PER_SECOND, audioFormat: { mimeType: 'audio/wav' }, provider: { maxBytes: null, maxDurationUs: 600_000_000, supportedFormats: ['wav'] }, checksumSeed: 'benchmark' }))

console.log('\n--- scaled PCM slicing (30-second artifact, 5-second timed slice) ---')
const wavBytes = canonicalWav(30)
const layout = parseWavLayout(wavBytes)
console.log(`artifact: ${(wavBytes.length / MiB).toFixed(3)} MiB, pcm data offset ${layout.dataOffset}, payload ${(layout.dataLength / MiB).toFixed(3)} MiB`)
const sliceRequest: ChunkReadRequest = { key: 'final/a/b/c', etag: '"etag"', size: wavBytes.length, artifactStartUs: 0, requestStartUs: 10_000_000, requestEndUs: 15_000_000, maxBytes: MiB }
const slice = planAudioSlice(layout, wavBytes.length, sliceRequest.artifactStartUs, sliceRequest.requestStartUs, sliceRequest.requestEndUs)
console.log(`one 5-second slice: ${(slice.byteLength / MiB).toFixed(3)} MiB (${(100 * slice.byteLength / wavBytes.length).toFixed(2)}% of the artifact), bytes ${slice.byteStart}..${slice.byteStart + slice.byteLength} (end exclusive)`)
const slicePlan = planAudioChunks({ sourceDurationUs: 30_000_000, sourceSizeBytes: wavBytes.length, audioFormat: { mimeType: 'audio/wav' }, targetChunkUs: 10_000_000, checksumSeed: 'benchmark-slice' })
let totalRead = 0
for (const chunk of slicePlan) {
  const { storage, reads } = countingStorage(wavBytes)
  await readChunkAudio(storage, { ...sliceRequest, requestStartUs: chunk.requestStartUs, requestEndUs: chunk.requestEndUs })
  totalRead += reads().reduce((sum, read) => sum + read.length, 0)
}
console.log(`reading all ${slicePlan.length} chunks (10-second target, 1.5-second overlap) moved ${totalRead} bytes including header probes`)
const { storage: benchStorage } = countingStorage(wavBytes)
await time('await slice + header for one 5-second chunk', 10, () => readChunkAudio(benchStorage, sliceRequest))

console.log('\n--- cross-chunk merge ---')
function chunksFor(count: number): MergeChunk[] {
  return Array.from({ length: count }, (_, index) => ({ id: `c${index}`, ordinal: index, ownedStartUs: index * 300_000_000, ownedEndUs: (index + 1) * 300_000_000, requestStartUs: Math.max(0, index * 300_000_000 - 1_500_000), requestEndUs: (index + 1) * 300_000_000 + 1_500_000 }))
}
function segmentFixture(total: number): MergeInput {
  const perChunk = 60
  const chunks = chunksFor(Math.ceil(total / perChunk))
  const segmentsByChunk = new Map<string, TranscriptSegment[]>(chunks.map((chunk) => [chunk.id, Array.from({ length: Math.min(perChunk, total - chunk.ordinal * perChunk) }, (_, index): TranscriptSegment => ({
    startUs: chunk.ownedStartUs + index * 5_000_000,
    endUs: chunk.ownedStartUs + (index + 1) * 5_000_000 - 1000,
    text: `segment ${chunk.ordinal}-${index}`, uncertainBoundary: false,
  }))]))
  return { chunks, segmentsByChunk, toleranceUs: 100_000 }
}
for (const total of [1000, 5000]) {
  const fixture = segmentFixture(total)
  const inputCount = [...fixture.segmentsByChunk.values()].reduce((sum, segments) => sum + segments.length, 0)
  await time(`merge ${inputCount} segments in ${fixture.chunks.length} chunks`, 5, () => mergeChunkSegments(fixture))
}
const overlapChunks = chunksFor(600)
const overlapSegments = new Map<string, TranscriptSegment[]>(overlapChunks.map((chunk) => [chunk.id, [
  { startUs: chunk.ownedStartUs + 2_000_000, endUs: chunk.ownedStartUs + 4_000_000, text: `interior ${chunk.ordinal}`, uncertainBoundary: false },
]]))
for (let index = 1; index < overlapChunks.length; index += 1) {
  const right = overlapChunks[index]!
  const boundary: TranscriptSegment = { startUs: right.ownedStartUs - 500_000, endUs: right.ownedStartUs + 500_000, text: `boundary ${index}`, uncertainBoundary: false }
  overlapSegments.get(overlapChunks[index - 1]!.id)!.push({ ...boundary })
  overlapSegments.get(right.id)!.push({ ...boundary })
}
const overlapFixture: MergeInput = { chunks: overlapChunks, segmentsByChunk: overlapSegments, toleranceUs: 100_000 }
const overlapInputCount = [...overlapSegments.values()].reduce((sum, segments) => sum + segments.length, 0)
console.log(`overlap fixture: ${overlapChunks.length} chunks, ${overlapInputCount} input segments, ${overlapChunks.length - 1} boundary pairs, ${mergeChunkSegments(overlapFixture).segments.length} merged segments`)
await time(`merge ${overlapChunks.length} chunks with boundary copies`, 5, () => mergeChunkSegments(overlapFixture))

console.log('\n--- export rendering ---')
const cuesFor = (count: number): TranscriptCue[] => prepareTranscriptCues(Array.from({ length: count }, (_, index): TranscriptExportInput => ({ startUs: index * 3_000_000, endUs: index * 3_000_000 + 2_900_000, text: 'မင်္ဂလာပါ segment with unicode' })))
for (const count of [1000, 5000]) {
  const cues = cuesFor(count)
  await time(`prepare ${count} cues (including input allocation)`, 5, () => cuesFor(count))
  await time(`render SRT ${cues.length} cues`, 5, () => renderSrt(cues))
  await time(`render WebVTT ${cues.length} cues`, 5, () => renderVtt(cues, { language: 'my' }))
  await time(`render plain text ${cues.length} cues`, 5, () => renderPlainText(cues))
  await time(`render JSON ${cues.length} cues`, 5, () => JSON.stringify(buildTranscriptJsonDocument(cues, { revision: 1, language: 'my' })))
}

console.log('\n--- determinism ---')
console.log(`SRT byte-identical across runs: ${renderSrt(cuesFor(500)) === renderSrt(cuesFor(500))}`)
const planA = planAudioChunks({ sourceDurationUs: 900_000_000, sourceSizeBytes: 900 * AUDIO_BYTES_PER_SECOND, audioFormat: { mimeType: 'audio/wav' }, checksumSeed: 'benchmark' })
const planB = planAudioChunks({ sourceDurationUs: 900_000_000, sourceSizeBytes: 900 * AUDIO_BYTES_PER_SECOND, audioFormat: { mimeType: 'audio/wav' }, checksumSeed: 'benchmark' })
console.log(`chunk identities stable across runs: ${JSON.stringify(planA.map((chunk) => chunk.id)) === JSON.stringify(planB.map((chunk) => chunk.id))}`)
