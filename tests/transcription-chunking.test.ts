import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OVERLAP_US,
  DEFAULT_TARGET_CHUNK_US,
  MAX_OVERLAP_US,
  ChunkPlanError,
  deduplicateOverlappingSegments,
  normalizeTranscriptSegments,
  planAudioChunks,
  type AudioChunkPlan,
  type ChunkPlanInput,
  type ProviderAudioLimits,
  type TranscriptSegment,
} from '../server/transcription/chunking.js'

const MINUTE = 60_000_000

/** Unrestricted provider limits: the planner must never assume a vendor ceiling. */
const OPEN_LIMITS: ProviderAudioLimits = { maxBytes: null, maxDurationUs: null, supportedFormats: [] }

function plan(overrides: Partial<ChunkPlanInput> = {}): AudioChunkPlan[] {
  return planAudioChunks({ sourceDurationUs: 5 * MINUTE, provider: OPEN_LIMITS, ...overrides })
}

function expectTimelineInvariants(chunks: readonly AudioChunkPlan[], sourceStartUs: number, sourceDurationUs: number): void {
  const sourceEndUs = sourceStartUs + sourceDurationUs
  expect(chunks.length).toBeGreaterThan(0)
  chunks.forEach((chunk, index) => {
    expect(chunk.index).toBe(index)
    expect(chunk.ordinal).toBe(index)
    expect(chunk.id.startsWith(`chunk-${String(index).padStart(6, '0')}-`)).toBe(true)
    expect(Number.isSafeInteger(chunk.chunkStartUs)).toBe(true)
    expect(Number.isSafeInteger(chunk.chunkEndUs)).toBe(true)
    expect(Number.isSafeInteger(chunk.requestStartUs)).toBe(true)
    expect(Number.isSafeInteger(chunk.requestEndUs)).toBe(true)
    expect(chunk.chunkStartUs).toBeGreaterThanOrEqual(sourceStartUs)
    expect(chunk.chunkEndUs).toBeGreaterThan(chunk.chunkStartUs)
    expect(chunk.chunkEndUs).toBeLessThanOrEqual(sourceEndUs)
    // Requests never leave the source timeline and always contain the owned span.
    expect(chunk.requestStartUs).toBeGreaterThanOrEqual(sourceStartUs)
    expect(chunk.requestEndUs).toBeLessThanOrEqual(sourceEndUs)
    expect(chunk.requestStartUs).toBeLessThanOrEqual(chunk.chunkStartUs)
    expect(chunk.requestEndUs).toBeGreaterThanOrEqual(chunk.chunkEndUs)
    expect(chunk.overlapBeforeUs).toBe(chunk.chunkStartUs - chunk.requestStartUs)
    expect(chunk.overlapAfterUs).toBe(chunk.requestEndUs - chunk.chunkEndUs)
    expect(chunk.durationUs).toBe(chunk.chunkEndUs - chunk.chunkStartUs)
    expect(chunk.requestDurationUs).toBe(chunk.requestEndUs - chunk.requestStartUs)
    expect(chunk.sourceStartOffsetUs).toBe(chunk.chunkStartUs - sourceStartUs)
    expect(chunk.requestStartOffsetUs).toBe(chunk.requestStartUs - sourceStartUs)
    expect(chunk.sourceStartUs).toBe(chunk.chunkStartUs)
    expect(chunk.sourceEndUs).toBe(chunk.chunkEndUs)
    expect(chunk.checksum).toBe(chunk.checksumSeed)
    expect(chunk.checksumSeed).toMatch(/^[0-9a-f]{64}$/)
    // Owned spans partition the source exactly: no gaps, no duplicate ownership.
    if (index > 0) expect(chunk.chunkStartUs).toBe(chunks[index - 1].chunkEndUs)
  })
  expect(chunks[0].chunkStartUs).toBe(sourceStartUs)
  expect(chunks[chunks.length - 1].chunkEndUs).toBe(sourceEndUs)
  expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(chunks.length)
  expect(new Set(chunks.map((chunk) => chunk.checksumSeed)).size).toBe(chunks.length)
}

describe('audio chunk planning defaults', () => {
  it('emits exactly one chunk for the 5-minute default target', () => {
    expect(DEFAULT_TARGET_CHUNK_US).toBe(5 * MINUTE)
    expect(DEFAULT_OVERLAP_US).toBe(1_500_000)
    const chunks = plan()
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ chunkStartUs: 0, chunkEndUs: 5 * MINUTE, requestStartUs: 0, requestEndUs: 5 * MINUTE, overlapBeforeUs: 0, overlapAfterUs: 0 })
    expectTimelineInvariants(chunks, 0, 5 * MINUTE)
  })

  it('splits a 15-minute source into ordered, gap-free chunks', () => {
    const chunks = plan({ sourceDurationUs: 15 * MINUTE })
    expect(chunks.length).toBeGreaterThan(1)
    expectTimelineInvariants(chunks, 0, 15 * MINUTE)
    // Every chunk except the last is separated from its neighbour by a real guard band.
    for (const chunk of chunks.slice(0, -1)) expect(chunk.overlapAfterUs).toBe(DEFAULT_OVERLAP_US)
    for (const chunk of chunks.slice(1)) expect(chunk.overlapBeforeUs).toBe(DEFAULT_OVERLAP_US)
  })

  it('is deterministic for identical input and seed-sensitive for identity', () => {
    const first = plan({ sourceDurationUs: 12 * MINUTE, checksumSeed: 'asset-a' })
    const second = plan({ sourceDurationUs: 12 * MINUTE, checksumSeed: 'asset-a' })
    expect(second).toEqual(first)
    const reseeded = plan({ sourceDurationUs: 12 * MINUTE, checksumSeed: 'asset-b' })
    expect(reseeded.map((chunk) => chunk.index)).toEqual(first.map((chunk) => chunk.index))
    expect(reseeded.map((chunk) => chunk.id)).not.toEqual(first.map((chunk) => chunk.id))
  })
})

describe('audio chunk planning provider limits', () => {
  it('clamps request duration to the caller-supplied provider duration limit', () => {
    const provider: ProviderAudioLimits = { maxBytes: null, maxDurationUs: 2 * MINUTE, supportedFormats: ['audio/mpeg'] }
    const chunks = plan({ sourceDurationUs: 10 * MINUTE, provider, audioFormat: { mimeType: 'audio/mpeg' } })
    expectTimelineInvariants(chunks, 0, 10 * MINUTE)
    for (const chunk of chunks) expect(chunk.requestDurationUs).toBeLessThanOrEqual(2 * MINUTE)
    expect(chunks.length).toBeGreaterThanOrEqual(5)
  })

  it('clamps request bytes to the caller-supplied provider byte limit', () => {
    const bytesPerSecond = 16_000
    const provider: ProviderAudioLimits = { maxBytes: 1_000_000, maxDurationUs: null, supportedFormats: [] }
    const chunks = plan({ sourceDurationUs: 10 * MINUTE, provider, bytesPerSecond })
    expectTimelineInvariants(chunks, 0, 10 * MINUTE)
    for (const chunk of chunks) {
      expect(chunk.estimatedBytes).toBeLessThanOrEqual(1_000_000)
      expect(chunk.estimatedBytes).toBe(Math.ceil(chunk.requestDurationUs * bytesPerSecond / 1_000_000))
    }
  })

  it('drives planning entirely from the caller limits object rather than a vendor table', () => {
    const sourceDurationUs = 20 * MINUTE
    const relaxed = plan({ sourceDurationUs, provider: { maxBytes: null, maxDurationUs: null, supportedFormats: [] } })
    const tightened = plan({ sourceDurationUs, provider: { maxBytes: null, maxDurationUs: MINUTE, supportedFormats: [] } })
    expect(tightened.length).toBeGreaterThan(relaxed.length)
    for (const chunk of tightened) expect(chunk.requestDurationUs).toBeLessThanOrEqual(MINUTE)
  })

  it('rejects an audio format the provider does not declare', () => {
    const provider: ProviderAudioLimits = { maxBytes: null, maxDurationUs: null, supportedFormats: ['audio/wav', 'flac'] }
    expect(() => plan({ provider, audioFormat: { mimeType: 'audio/aac' } })).toThrow(ChunkPlanError)
    expect(() => plan({ provider, audioFormat: { mimeType: 'audio/aac' } })).toThrow(/format_unsupported/)
    expect(plan({ provider, audioFormat: { codec: 'FLAC' } })).toHaveLength(1)
    // An empty supported list means unrestricted, not "nothing supported".
    expect(plan({ provider: OPEN_LIMITS, audioFormat: { mimeType: 'audio/aac' } })).toHaveLength(1)
  })

  it('rejects limits that cannot accommodate a single chunk', () => {
    // 1 byte at 2 MB/s is under one microsecond of audio.
    const provider: ProviderAudioLimits = { maxBytes: 1, maxDurationUs: null, supportedFormats: [] }
    expect(() => plan({ provider, bytesPerSecond: 2_000_000 })).toThrow(/limit_unachievable/)
  })
})

describe('audio chunk planning offsets and overlap', () => {
  it('keeps absolute timestamps exact when the source starts at a non-zero offset', () => {
    const sourceStartUs = 3 * MINUTE + 250_000
    const sourceDurationUs = 12 * MINUTE
    const chunks = plan({ sourceStartUs, sourceDurationUs })
    expectTimelineInvariants(chunks, sourceStartUs, sourceDurationUs)
    expect(chunks[0].chunkStartUs).toBe(sourceStartUs)
    expect(chunks[0].sourceStartOffsetUs).toBe(0)
    expect(chunks[0].requestStartOffsetUs).toBe(0)
    expect(chunks[chunks.length - 1].chunkEndUs).toBe(sourceStartUs + sourceDurationUs)
    expect(chunks[chunks.length - 1].sourceEndOffsetUs).toBe(sourceDurationUs)
    for (const chunk of chunks) expect(chunk.requestStartUs).toBeGreaterThanOrEqual(sourceStartUs)
  })

  it('never emits negative offsets or duplicate ids', () => {
    const chunks = plan({ sourceStartUs: 500, sourceDurationUs: 9 * MINUTE })
    for (const chunk of chunks) {
      expect(chunk.sourceStartOffsetUs).toBeGreaterThanOrEqual(0)
      expect(chunk.requestStartOffsetUs).toBeGreaterThanOrEqual(0)
      expect(chunk.requestEndOffsetUs).toBeLessThanOrEqual(9 * MINUTE)
      expect(chunk.estimatedBytes).toBeGreaterThan(0)
    }
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(chunks.length)
  })

  it('bounds a caller overlap that would exceed the target chunk size', () => {
    const chunks = plan({ sourceDurationUs: 20 * MINUTE, overlapUs: 10 * MINUTE })
    expectTimelineInvariants(chunks, 0, 20 * MINUTE)
    for (const chunk of chunks) {
      expect(chunk.overlapBeforeUs).toBeLessThanOrEqual(MAX_OVERLAP_US)
      expect(chunk.overlapAfterUs).toBeLessThanOrEqual(MAX_OVERLAP_US)
      expect(chunk.requestDurationUs).toBeLessThanOrEqual(DEFAULT_TARGET_CHUNK_US)
    }
  })

  it('honours an explicit zero overlap without emitting guard bands', () => {
    const chunks = plan({ sourceDurationUs: 12 * MINUTE, overlapUs: 0 })
    for (const chunk of chunks) {
      expect(chunk.overlapBeforeUs).toBe(0)
      expect(chunk.overlapAfterUs).toBe(0)
      expect(chunk.requestStartUs).toBe(chunk.chunkStartUs)
      expect(chunk.requestEndUs).toBe(chunk.chunkEndUs)
    }
  })

  it('rejects invalid planning inputs instead of silently repairing them', () => {
    const invalid: Array<Partial<ChunkPlanInput>> = [
      { sourceDurationUs: 0 },
      { sourceDurationUs: -1 },
      { sourceDurationUs: 1.5 },
      { sourceStartUs: -1 },
      { overlapUs: -1 },
      { targetChunkUs: 0 },
    ]
    for (const overrides of invalid) expect(() => plan(overrides)).toThrow(ChunkPlanError)
    expect(() => plan({ sourceDurationUs: Number.MAX_SAFE_INTEGER, provider: OPEN_LIMITS })).toThrow(ChunkPlanError)
  })
})

describe('transcript segment normalization', () => {
  const at = (startUs: number, endUs: number, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment =>
    ({ startUs, endUs, text, uncertainBoundary: false, ...extra })

  it('sorts out-of-order provider segments and flags the uncertain boundaries', () => {
    const normalized = normalizeTranscriptSegments([
      at(4_000_000, 5_000_000, 'third'),
      at(1_000_000, 2_000_000, 'second'),
      at(0, 1_000_000, 'first'),
    ])
    expect(normalized.map((segment) => segment.text)).toEqual(['first', 'second', 'third'])
    expect(normalized.every((segment) => segment.uncertainBoundary)).toBe(true)
  })

  it('keeps already ordered segments unflagged', () => {
    const normalized = normalizeTranscriptSegments([at(0, 1_000_000, 'a'), at(1_000_000, 2_500_000, 'b')])
    expect(normalized.map((segment) => segment.text)).toEqual(['a', 'b'])
    expect(normalized.every((segment) => segment.uncertainBoundary)).toBe(false)
  })

  it('rejects invalid timestamps through the callback rather than inventing them', () => {
    const rejected: TranscriptSegment[] = []
    const normalized = normalizeTranscriptSegments([
      at(0, 1_000_000, 'valid'),
      at(2_000_000, 2_000_000, 'zero-length'),
      at(3_000_000, 2_000_000, 'reversed'),
      { startUs: Number.NaN, endUs: 4_000_000, text: 'nan', uncertainBoundary: false },
      { startUs: 0.5, endUs: 4_000_000, text: 'fractional', uncertainBoundary: false },
    ], { rejected: (segment) => rejected.push(segment) })
    expect(normalized.map((segment) => segment.text)).toEqual(['valid'])
    expect(rejected.map((segment) => segment.text)).toEqual(['zero-length', 'reversed', 'nan', 'fractional'])
    expect(normalized[0].words).toBeUndefined()
  })

  it('clamps segments to the source window and marks clamped boundaries uncertain', () => {
    const normalized = normalizeTranscriptSegments([at(0, 2_000_000, 'spanning')], { sourceStartUs: 500_000, sourceEndUs: 1_500_000 })
    expect(normalized[0]).toMatchObject({ startUs: 500_000, endUs: 1_500_000, uncertainBoundary: true })
  })

  it('never derives word timestamps but drops unusable provider words', () => {
    const normalized = normalizeTranscriptSegments([
      at(0, 2_000_000, 'hello world', {
        words: [
          { startUs: 0, endUs: 900_000, text: 'hello' },
          { startUs: 900_000, endUs: 900_000, text: 'zero' },
          { startUs: Number.NaN, endUs: 1_500_000, text: 'nan' },
        ],
      }),
      at(2_000_000, 3_000_000, 'no words'),
    ])
    expect(normalized[0].words?.map((word) => word.text)).toEqual(['hello'])
    expect(normalized[1].words).toBeUndefined()
  })
})

describe('transcript overlap deduplication', () => {
  const at = (startUs: number, endUs: number, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment =>
    ({ startUs, endUs, text, uncertainBoundary: false, ...extra })

  it('removes a duplicated provider copy of the same region', () => {
    const deduped = deduplicateOverlappingSegments([
      at(0, 2_000_000, 'Hello there'),
      at(0, 2_000_000, 'hello   there', { id: 'seg-1' }),
    ])
    expect(deduped).toHaveLength(1)
    expect(deduped[0].text).toBe('Hello there')
  })

  it('removes a shifted copy only within the explicit tolerance', () => {
    const strict = deduplicateOverlappingSegments([at(0, 2_000_000, 'repeat'), at(200_000, 2_200_000, 'repeat')])
    expect(strict).toHaveLength(2)
    const tolerant = deduplicateOverlappingSegments([at(0, 2_000_000, 'repeat'), at(200_000, 2_200_000, 'repeat')], { overlapToleranceUs: 250_000 })
    expect(tolerant).toHaveLength(1)
  })

  it('preserves legitimate repeated dialogue at different times', () => {
    const deduped = deduplicateOverlappingSegments([
      at(0, 1_000_000, 'thank you'),
      at(5_000_000, 6_000_000, 'thank you'),
      at(9_000_000, 10_000_000, 'Thank  You'),
    ])
    expect(deduped.map((segment) => segment.startUs)).toEqual([0, 5_000_000, 9_000_000])
    expect(deduped.every((segment) => !segment.uncertainBoundary)).toBe(true)
  })

  it('flags ambiguous same-text overlap instead of guessing a boundary', () => {
    const deduped = deduplicateOverlappingSegments([at(0, 2_000_000, 'overlap'), at(1_000_000, 3_000_000, 'overlap')])
    expect(deduped).toHaveLength(2)
    expect(deduped[0].uncertainBoundary).toBe(false)
    expect(deduped[1].uncertainBoundary).toBe(true)
  })

  it('returns segments in timeline order regardless of input order', () => {
    const deduped = deduplicateOverlappingSegments([at(4_000_000, 5_000_000, 'c'), at(0, 1_000_000, 'a'), at(2_000_000, 3_000_000, 'b')])
    expect(deduped.map((segment) => segment.text)).toEqual(['a', 'b', 'c'])
  })
})
