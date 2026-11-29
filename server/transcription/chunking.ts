import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * Deterministic, provider-aware audio chunk planning.
 *
 * Every timeline value is an integer number of microseconds. Chunk identity and
 * checksums are derived only from the caller-supplied seed plus the canonical
 * chunk fields, so an identical input always yields identical chunk ids.
 */

export const DEFAULT_TARGET_CHUNK_US = 300_000_000 /** 5 minutes */
export const DEFAULT_OVERLAP_US = 1_500_000 /** 1.5s guard band per side */
export const MAX_OVERLAP_US = 15_000_000
export const DEFAULT_BYTES_PER_SECOND = 16_000
export const MAX_SOURCE_DURATION_US = 7 * 24 * 60 * 60 * 1_000_000
export const MAX_CHUNK_COUNT = 100_000

export type ChunkPlanErrorCode = 'invalid_input' | 'limit_unachievable' | 'format_unsupported' | 'chunk_count_exceeded'

export class ChunkPlanError extends Error {
  constructor(public readonly code: ChunkPlanErrorCode, public readonly detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'ChunkPlanError'
  }
}

/** Provider audio limits are caller-supplied; no vendor table is hardcoded here. */
export interface ProviderAudioLimits {
  readonly maxBytes: number | null
  readonly maxDurationUs: number | null
  readonly supportedFormats: readonly string[]
}

export interface AudioFormat {
  readonly bytesPerSecond?: number
  readonly bitrateBps?: number
  readonly sampleRateHz?: number
  readonly channels?: number
  readonly bitsPerSample?: number
  readonly mimeType?: string
  readonly codec?: string
}

export interface ChunkPlanInput {
  readonly sourceDurationUs: number
  /** Absolute start of the serviced source span, usually 0. */
  readonly sourceStartUs?: number
  readonly targetChunkUs?: number
  readonly maxChunkUs?: number
  readonly overlapUs?: number
  readonly provider?: ProviderAudioLimits
  readonly bytesPerSecond?: number
  readonly sourceSizeBytes?: number
  readonly audioFormat?: AudioFormat
  readonly checksumSeed?: string
}

export interface AudioChunkPlan {
  readonly index: number
  readonly id: string
  /** Exact, gap-free source span owned by this chunk. */
  readonly chunkStartUs: number
  readonly chunkEndUs: number
  /** Span actually sent to the provider: the owned span plus bounded overlap. */
  readonly requestStartUs: number
  readonly requestEndUs: number
  readonly durationUs: number
  readonly requestDurationUs: number
  readonly overlapBeforeUs: number
  readonly overlapAfterUs: number
  /** Offsets relative to the plan's source start. */
  readonly sourceStartOffsetUs: number
  readonly sourceEndOffsetUs: number
  readonly requestStartOffsetUs: number
  readonly requestEndOffsetUs: number
  readonly estimatedBytes: number
  readonly checksumSeed: string
  /** Storage alias of `checksumSeed`. */
  readonly checksum: string
  /** Storage alias of `index`. */
  readonly ordinal: number
  /** Storage alias of `chunkStartUs`. */
  readonly sourceStartUs: number
  /** Storage alias of `chunkEndUs`. */
  readonly sourceEndUs: number
}

const audioFormatSchema = z.object({
  bytesPerSecond: z.number().int().nonnegative().optional(),
  bitrateBps: z.number().int().nonnegative().optional(),
  sampleRateHz: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  bitsPerSample: z.number().int().positive().optional(),
  mimeType: z.string().optional(),
  codec: z.string().optional(),
}).passthrough()

const providerLimitsSchema = z.object({
  maxBytes: z.number().int().nonnegative().nullable(),
  maxDurationUs: z.number().int().positive().nullable(),
  supportedFormats: z.array(z.string()).default([]),
}).passthrough()

const planInputSchema = z.object({
  sourceDurationUs: z.number().int().positive(),
  sourceStartUs: z.number().int().nonnegative().default(0),
  targetChunkUs: z.number().int().positive().optional(),
  maxChunkUs: z.number().int().positive().optional(),
  overlapUs: z.number().int().nonnegative().optional(),
  provider: providerLimitsSchema.optional(),
  bytesPerSecond: z.number().int().positive().optional(),
  sourceSizeBytes: z.number().int().nonnegative().optional(),
  audioFormat: audioFormatSchema.optional(),
  checksumSeed: z.string().min(1).default('capdub-audio-chunk-v1'),
}).passthrough()

function bounded(value: number, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new ChunkPlanError('invalid_input', name)
  return value
}

/** Average bytes per second, preferring a caller figure, then measured size, then container metadata. */
function resolveBytesPerSecond(input: { bytesPerSecond?: number; sourceSizeBytes?: number; audioFormat?: AudioFormat }, durationUs: number): number {
  if (input.bytesPerSecond) return bounded(input.bytesPerSecond, 'bytesPerSecond')
  if (input.sourceSizeBytes) return Math.max(1, Math.ceil(input.sourceSizeBytes * 1_000_000 / durationUs))
  const format = input.audioFormat ?? {}
  if (format.bytesPerSecond) return format.bytesPerSecond
  if (format.bitrateBps) return Math.max(1, Math.ceil(format.bitrateBps / 8))
  if (format.sampleRateHz && format.channels && format.bitsPerSample) return Math.max(1, Math.ceil(format.sampleRateHz * format.channels * format.bitsPerSample / 8))
  return DEFAULT_BYTES_PER_SECOND
}

/** Formats are compared case-insensitively on MIME type or codec; an empty provider list means unrestricted. */
function assertFormatSupported(provider: ProviderAudioLimits, format: AudioFormat | undefined): void {
  const declared = [format?.mimeType, format?.codec].filter((value): value is string => typeof value === 'string' && value.length > 0).map((value) => value.trim().toLocaleLowerCase())
  if (declared.length === 0 || provider.supportedFormats.length === 0) return
  const supported = provider.supportedFormats.map((value) => value.trim().toLocaleLowerCase())
  const aliases = (value: string): string[] => {
    const extension = value.split('/').pop()?.replace(/^x-/, '') ?? value
    return [value, extension, extension.split('-').pop() ?? extension]
  }
  if (declared.some((value) => aliases(value).some((alias) => supported.some((entry) => aliases(entry).includes(alias))))) return
  throw new ChunkPlanError('format_unsupported', declared.join(','))
}

/**
 * Plans ordered chunks covering `[sourceStartUs, sourceStartUs + sourceDurationUs)`.
 *
 * Owned source spans never overlap and leave no gaps. Overlap only widens the
 * provider request span, and is clamped so a request always stays inside the
 * source timeline and inside the provider byte/duration ceilings.
 */
export function planAudioChunks(input: ChunkPlanInput): AudioChunkPlan[] {
  const parsed = planInputSchema.safeParse(input)
  if (!parsed.success) throw new ChunkPlanError('invalid_input', parsed.error.issues[0]?.path.join('.') || 'input')
  const value = parsed.data
  const durationUs = bounded(value.sourceDurationUs, 'sourceDurationUs', MAX_SOURCE_DURATION_US)
  const sourceStartUs = bounded(value.sourceStartUs, 'sourceStartUs')
  const sourceEndUs = sourceStartUs + durationUs
  if (!Number.isSafeInteger(sourceEndUs)) throw new ChunkPlanError('invalid_input', 'sourceEndUs')

  const provider: ProviderAudioLimits = value.provider ?? { maxBytes: null, maxDurationUs: null, supportedFormats: [] }
  assertFormatSupported(provider, value.audioFormat)
  const bytesPerSecond = resolveBytesPerSecond(value, durationUs)

  const byteCeilingUs = provider.maxBytes === null ? Number.MAX_SAFE_INTEGER : Math.floor(provider.maxBytes * 1_000_000 / bytesPerSecond)
  const chunkCeilingUs = Math.min(
    bounded(value.targetChunkUs ?? DEFAULT_TARGET_CHUNK_US, 'targetChunkUs'),
    value.maxChunkUs === undefined ? Number.MAX_SAFE_INTEGER : bounded(value.maxChunkUs, 'maxChunkUs'),
    provider.maxDurationUs === null ? Number.MAX_SAFE_INTEGER : provider.maxDurationUs,
    byteCeilingUs,
  )
  if (chunkCeilingUs < 1) throw new ChunkPlanError('limit_unachievable', 'provider limits cannot accommodate any audio')

  const overlapUs = Math.min(
    bounded(value.overlapUs ?? DEFAULT_OVERLAP_US, 'overlapUs'),
    MAX_OVERLAP_US,
    Math.floor(chunkCeilingUs / 4),
  )
  const ownedDurationUs = chunkCeilingUs - 2 * overlapUs

  const chunks: AudioChunkPlan[] = []
  let cursor = sourceStartUs
  while (cursor < sourceEndUs) {
    if (chunks.length >= MAX_CHUNK_COUNT) throw new ChunkPlanError('chunk_count_exceeded', String(MAX_CHUNK_COUNT))
    const index = chunks.length
    const requestStartUs = Math.max(sourceStartUs, cursor - overlapUs)
    let chunkEndUs = Math.min(sourceEndUs, cursor + ownedDurationUs)
    // Absorb a short tail rather than emitting a stub chunk, but only when the
    // widened request still fits the provider ceiling.
    if (chunkEndUs < sourceEndUs && sourceEndUs - chunkEndUs <= ownedDurationUs && sourceEndUs - requestStartUs <= chunkCeilingUs) chunkEndUs = sourceEndUs
    const requestEndUs = Math.min(sourceEndUs, chunkEndUs + overlapUs)
    const requestDurationUs = requestEndUs - requestStartUs
    if (requestDurationUs < 1) throw new ChunkPlanError('limit_unachievable', 'empty request span')
    const estimatedBytes = Math.max(1, Math.ceil(requestDurationUs * bytesPerSecond / 1_000_000))
    if (provider.maxDurationUs !== null && requestDurationUs > provider.maxDurationUs) throw new ChunkPlanError('limit_unachievable', 'request exceeds provider duration limit')
    if (provider.maxBytes !== null && estimatedBytes > provider.maxBytes) throw new ChunkPlanError('limit_unachievable', 'request exceeds provider byte limit')
    const checksumSeed = createHash('sha256').update(JSON.stringify({
      seed: value.checksumSeed,
      index,
      chunkStartUs: cursor,
      chunkEndUs,
      requestStartUs,
      requestEndUs,
      estimatedBytes,
    })).digest('hex')
    chunks.push({
      index,
      id: `chunk-${String(index).padStart(6, '0')}-${checksumSeed.slice(0, 16)}`,
      chunkStartUs: cursor,
      chunkEndUs,
      requestStartUs,
      requestEndUs,
      durationUs: chunkEndUs - cursor,
      requestDurationUs,
      overlapBeforeUs: cursor - requestStartUs,
      overlapAfterUs: requestEndUs - chunkEndUs,
      sourceStartOffsetUs: cursor - sourceStartUs,
      sourceEndOffsetUs: chunkEndUs - sourceStartUs,
      requestStartOffsetUs: requestStartUs - sourceStartUs,
      requestEndOffsetUs: requestEndUs - sourceStartUs,
      estimatedBytes,
      checksumSeed,
      checksum: checksumSeed,
      ordinal: index,
      sourceStartUs: cursor,
      sourceEndUs: chunkEndUs,
    })
    cursor = chunkEndUs
  }
  return chunks
}

export interface TranscriptWord {
  readonly startUs: number
  readonly endUs: number
  readonly text: string
  readonly [key: string]: unknown
}

export interface TranscriptSegment {
  readonly startUs: number
  readonly endUs: number
  readonly text: string
  readonly words?: readonly TranscriptWord[]
  readonly confidence?: number
  readonly id?: string
  readonly chunkId?: string
  readonly uncertainBoundary: boolean
  readonly [key: string]: unknown
}

export interface SegmentNormalizationOptions {
  readonly sourceStartUs?: number
  readonly sourceEndUs?: number
  /** Receives provider segments that cannot be placed on the timeline, instead of dropping them silently. */
  readonly rejected?: (segment: TranscriptSegment) => void
}

const textKey = (text: string) => text.trim().replace(/\s+/g, ' ').toLocaleLowerCase()

const isWordPlaced = (word: TranscriptWord) => Number.isSafeInteger(word.startUs) && Number.isSafeInteger(word.endUs) && word.startUs >= 0 && word.endUs > word.startUs

/**
 * Orders provider segments onto the source timeline. Timestamps are only clamped
 * or dropped — never inferred, interpolated, or invented.
 */
export function normalizeTranscriptSegments(segments: readonly TranscriptSegment[], options: SegmentNormalizationOptions = {}): TranscriptSegment[] {
  const sourceStartUs = bounded(options.sourceStartUs ?? 0, 'sourceStartUs')
  const sourceEndUs = options.sourceEndUs === undefined ? null : bounded(options.sourceEndUs, 'sourceEndUs')
  const candidates: Array<{ segment: TranscriptSegment; originalStart: number; originalIndex: number }> = []
  segments.forEach((segment, originalIndex) => {
    let uncertain = segment.uncertainBoundary === true
    let startUs = segment.startUs
    let endUs = segment.endUs
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || endUs <= startUs || endUs <= 0) { options.rejected?.(segment); return }
    if (startUs < sourceStartUs) { startUs = sourceStartUs; uncertain = true }
    if (sourceEndUs !== null && endUs > sourceEndUs) { endUs = sourceEndUs; uncertain = true }
    if (endUs <= startUs) { options.rejected?.(segment); return }
    candidates.push({
      segment: {
        ...segment,
        startUs,
        endUs,
        uncertainBoundary: uncertain,
        ...(segment.words ? { words: segment.words.filter(isWordPlaced).map((word) => ({ ...word })) } : {}),
      },
      originalStart: segment.startUs,
      originalIndex,
    })
  })
  const wasOrdered = candidates.every((candidate, i) => i === 0 || candidate.originalStart >= candidates[i - 1].originalStart)
  candidates.sort((a, b) => a.segment.startUs - b.segment.startUs || a.segment.endUs - b.segment.endUs || a.originalIndex - b.originalIndex)
  return candidates.map((candidate) => (wasOrdered ? candidate.segment : { ...candidate.segment, uncertainBoundary: true }))
}

export interface DeduplicationOptions {
  /** Boundary slack, in microseconds, for recognising a provider copy of the same region. Default 0. */
  readonly overlapToleranceUs?: number
}

/**
 * Collapses only provider copies of the same region: identical text at
 * effectively identical boundaries, or an explicitly shared segment id.
 * Legitimate repeated dialogue at different times is preserved, and ambiguous
 * overlap is retained with `uncertainBoundary` instead of being guessed away.
 */
export function deduplicateOverlappingSegments(segments: readonly TranscriptSegment[], options: DeduplicationOptions = {}): TranscriptSegment[] {
  const toleranceUs = bounded(options.overlapToleranceUs ?? 0, 'overlapToleranceUs')
  const ordered = [...segments].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs || textKey(a.text).localeCompare(textKey(b.text)))
  const output: TranscriptSegment[] = []
  // Only segments sharing a text key can ever be a duplicate or an ambiguous repeat, so candidates
  // are bucketed by that key. Entries arrive in ascending start order, which lets the backwards scan
  // stop as soon as an entry is neither within the near-duplicate tolerance nor able to overlap.
  const buckets = new Map<string, { entries: { startUs: number; endUs: number; index: number }[]; maxEnd: number[] }>()
  for (const candidate of ordered) {
    const key = textKey(candidate.text)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { entries: [], maxEnd: [] }
      buckets.set(key, bucket)
    }
    let duplicateOf = -1
    let ambiguous = false
    for (let cursor = bucket.entries.length - 1; cursor >= 0; cursor -= 1) {
      const entry = bucket.entries[cursor]
      if (candidate.startUs - entry.startUs > toleranceUs && bucket.maxEnd[cursor] <= candidate.startUs) break
      if (entry.startUs < candidate.endUs && candidate.startUs < entry.endUs) ambiguous = true
      const existing = output[entry.index]
      const sharedId = existing.id !== undefined && candidate.id !== undefined && existing.id === candidate.id
      const sameBoundary = Math.abs(existing.startUs - candidate.startUs) <= toleranceUs && Math.abs(existing.endUs - candidate.endUs) <= toleranceUs
      if (sharedId || sameBoundary) duplicateOf = entry.index
    }
    if (duplicateOf >= 0) {
      const existing = output[duplicateOf]
      output[duplicateOf] = {
        ...existing,
        words: existing.words ?? candidate.words,
        confidence: existing.confidence ?? candidate.confidence,
        uncertainBoundary: existing.uncertainBoundary || candidate.uncertainBoundary,
      }
      continue
    }
    bucket.entries.push({ startUs: candidate.startUs, endUs: candidate.endUs, index: output.length })
    bucket.maxEnd.push(Math.max(candidate.endUs, bucket.maxEnd.length > 0 ? bucket.maxEnd[bucket.maxEnd.length - 1] : 0))
    output.push(ambiguous ? { ...candidate, uncertainBoundary: true } : candidate)
  }
  return output
}
