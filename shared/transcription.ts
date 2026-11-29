import { z } from 'zod'

/**
 * Phase 4B transcript contract shared by the transcription API, worker, studio and exporters.
 *
 * Timeline values are integer media-relative microseconds inside the safe JSON integer range and
 * intervals are half-open `[startUs, endUs)`, matching the Phase 3B/3C manifests. Provider adapters
 * that speak floating seconds convert at their own boundary; nothing float-shaped is persisted or
 * transported here.
 */

export const TRANSCRIPT_MANIFEST_VERSION = 1
export const TRANSCRIPT_CONTRACT_VERSION = 1
export const TRANSCRIPT_OUTPUT_SCHEMA_VERSION = 1
export const MAX_SEGMENT_DURATION_US = 600_000_000
export const MAX_SEGMENTS = 200_000

export const microsecondsSchema = z.number().int().nonnegative().safe()
export const positiveMicrosecondsSchema = microsecondsSchema.positive()
export const safeUs = microsecondsSchema

/** ISO-639-1/639-3 style code. Stored and compared canonicalized (trimmed, lowercase). */
export const languageCodeSchema = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/)
export const transcriptionLanguageSchema = languageCodeSchema.nullable()
export type LanguageCode = z.infer<typeof languageCodeSchema>

/**
 * Run states. `outcome_unknown` is the honest state of a provider call whose result could not be
 * established: it is never treated as success and never retried blindly.
 */
export const TRANSCRIPTION_RUN_STATES = [
  'queued', 'preparing_audio', 'transcribing', 'merging', 'validating',
  'completed', 'completed_with_warnings', 'failed', 'cancelling', 'cancelled', 'outcome_unknown',
] as const
export const TRANSCRIPTION_CHUNK_STATES = ['pending', 'queued', 'running', 'completed', 'failed', 'cancelled', 'skipped'] as const
export const TRANSCRIPT_VERSION_STATES = ['draft', 'published', 'superseded', 'archived'] as const
/** How a value entered the transcript: provider output, a deterministic derivation, or a human edit. */
export const TRANSCRIPT_PROVENANCES = ['provider', 'derived', 'manual'] as const

export const transcriptionRunStateSchema = z.enum(TRANSCRIPTION_RUN_STATES)
export const transcriptRunStateSchema = transcriptionRunStateSchema
export type TranscriptionRunState = z.infer<typeof transcriptionRunStateSchema>

export const transcriptionChunkStateSchema = z.enum(TRANSCRIPTION_CHUNK_STATES)
export const transcriptChunkStateSchema = transcriptionChunkStateSchema
export type TranscriptionChunkState = z.infer<typeof transcriptionChunkStateSchema>

export const transcriptVersionStateSchema = z.enum(TRANSCRIPT_VERSION_STATES)
export type TranscriptVersionState = z.infer<typeof transcriptVersionStateSchema>

export const transcriptProvenanceSchema = z.enum(TRANSCRIPT_PROVENANCES)
export const provenanceSchema = transcriptProvenanceSchema
export type TranscriptProvenance = z.infer<typeof transcriptProvenanceSchema>

export const transcriptExportFormatSchema = z.enum(['srt', 'vtt', 'txt', 'json'])
export type TranscriptExportFormat = z.infer<typeof transcriptExportFormatSchema>

export const transcriptionOptionsSchema = z.object({
  language: languageCodeSchema.nullable().default(null),
  includeWords: z.boolean().default(false),
  diarization: z.boolean().default(false),
  timestampGranularity: z.enum(['segment', 'word']).default('segment'),
}).strict()
export const transcriptOptionsSchema = transcriptionOptionsSchema
export type TranscriptionOptions = z.infer<typeof transcriptionOptionsSchema>

const confidenceSchema = z.number().finite().min(0).max(1).nullable()
const timestampSchema = z.string().datetime({ offset: true })
const speakerLabelSchema = z.string().trim().min(1).max(120)
const checksumSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const transcriptWordSchema = z.object({
  id: z.string().uuid().optional(),
  startUs: microsecondsSchema,
  endUs: positiveMicrosecondsSchema,
  text: z.string().min(1).max(16_384),
  confidence: confidenceSchema.default(null),
  speakerLabel: speakerLabelSchema.nullable().default(null),
  provenance: transcriptProvenanceSchema.default('provider'),
}).strict().superRefine((word, ctx) => {
  if (word.endUs <= word.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Word must have positive duration' })
})
export type TranscriptWord = z.infer<typeof transcriptWordSchema>

export const transcriptSegmentSchema = z.object({
  id: z.string().uuid(),
  ordinal: z.number().int().nonnegative(),
  startUs: microsecondsSchema,
  endUs: positiveMicrosecondsSchema,
  text: z.string().max(64_000),
  confidence: confidenceSchema.default(null),
  speakerLabel: speakerLabelSchema.nullable().default(null),
  /** Source chunk identity, retained so a retried chunk can be reconciled. Null for manual rows. */
  chunkId: z.string().uuid().nullable().default(null),
  words: z.array(transcriptWordSchema).max(20_000).default([]),
  uncertainBoundary: z.boolean().default(false),
  provenance: transcriptProvenanceSchema.default('provider'),
  revision: z.number().int().positive().default(1),
  createdAt: timestampSchema.nullable().default(null),
  updatedAt: timestampSchema.nullable().default(null),
}).strict().superRefine((segment, ctx) => {
  if (segment.endUs <= segment.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Segment must have positive duration' })
  if (segment.endUs - segment.startUs > MAX_SEGMENT_DURATION_US) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Segment exceeds the maximum duration' })
  for (const [index, word] of segment.words.entries()) {
    if (word.startUs < segment.startUs || word.endUs > segment.endUs) ctx.addIssue({ code: 'custom', path: ['words', index], message: 'Word is outside its segment' })
    if (index > 0 && word.startUs < segment.words[index - 1].startUs) ctx.addIssue({ code: 'custom', path: ['words', index], message: 'Words must be ordered' })
  }
})
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>
export const transcriptionSegmentSchema = transcriptSegmentSchema
export type TranscriptionSegment = TranscriptSegment

/** Read DTO for one stored segment of a specific transcript version. */
export const transcriptSegmentDtoSchema = z.object({
  id: z.string().uuid(), versionId: z.string().uuid(), ordinal: z.number().int().nonnegative(),
  startUs: microsecondsSchema, endUs: positiveMicrosecondsSchema, text: z.string(),
  speaker: speakerLabelSchema.nullable().default(null), confidence: confidenceSchema.default(null),
  provenance: transcriptProvenanceSchema, revision: z.number().int().positive().nullable().default(null),
  editedAt: timestampSchema.nullable().default(null),
}).strict()
export const transcriptionSegmentDtoSchema = transcriptSegmentDtoSchema
export type TranscriptSegmentDto = z.infer<typeof transcriptSegmentDtoSchema>
export type TranscriptionSegmentDto = TranscriptSegmentDto

/** Manual edit payload; identity, ordinal, provenance and revision are assigned by the server. */
export const transcriptSegmentEditSchema = z.object({
  id: z.string().uuid().optional(),
  startUs: microsecondsSchema,
  endUs: positiveMicrosecondsSchema,
  text: z.string().max(64_000),
  speakerLabel: speakerLabelSchema.nullable().default(null),
}).strict().superRefine((segment, ctx) => {
  if (segment.endUs <= segment.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Segment must have positive duration' })
})
export type TranscriptSegmentEdit = z.infer<typeof transcriptSegmentEditSchema>

export const TRANSCRIPT_EDIT_OPERATIONS = ['edit_text', 'adjust_timing', 'split_segment', 'merge_segments', 'delete_segment', 'insert_segment', 'set_speaker', 'restore_version'] as const
export const transcriptEditOperationSchema = z.enum(TRANSCRIPT_EDIT_OPERATIONS)
export type TranscriptEditOperation = z.infer<typeof transcriptEditOperationSchema>

/** Version 1 is the immutable provider original; every edit or restore materialises a new version. */
export const transcriptVersionSchema = z.object({
  id: z.string().uuid(), runId: z.string().uuid(), version: z.number().int().positive(),
  state: transcriptVersionStateSchema, provenance: transcriptProvenanceSchema,
  segmentCount: z.number().int().nonnegative(), language: languageCodeSchema.nullable(),
  checksum: checksumSchema.nullable().default(null), createdAt: timestampSchema,
  createdBy: z.string().uuid().nullable(), restoredFromVersionId: z.string().uuid().nullable(),
}).strict()
export const transcriptVersionDtoSchema = transcriptVersionSchema
export const transcriptionVersionDtoSchema = transcriptVersionSchema
export type TranscriptVersion = z.infer<typeof transcriptVersionSchema>
export type TranscriptVersionDto = TranscriptVersion
export type TranscriptionVersionDto = TranscriptVersionDto

export const transcriptEditSchema = z.object({
  id: z.number().int().nonnegative(), runId: z.string().uuid(), versionId: z.string().uuid().nullable(),
  actorId: z.string().uuid().nullable(), operation: transcriptEditOperationSchema,
  segmentIds: z.array(z.string().uuid()).max(1000), createdAt: timestampSchema,
}).strict()
export const transcriptEditDtoSchema = transcriptEditSchema
export type TranscriptEditDto = z.infer<typeof transcriptEditSchema>

/**
 * Read DTO of one durable run. `manifestRunId` names the Phase 3C pipeline run whose verified audio
 * artifact is being transcribed, matching the `manifest_run_id` column.
 */
export const transcriptionRunDtoSchema = z.object({
  id: z.string().uuid(), projectId: z.string().uuid(), sourceAssetId: z.string().uuid(), manifestRunId: z.string().uuid(),
  audioArtifactId: z.string().uuid(), selectedAudioStreamIndex: z.number().int().nonnegative(),
  contractVersion: z.number().int().positive(), outputSchemaVersion: z.number().int().positive(),
  state: transcriptionRunStateSchema, progress: z.number().int().min(0).max(100),
  chunkCount: z.number().int().nonnegative(), completedChunks: z.number().int().nonnegative(), failedChunks: z.number().int().nonnegative(),
  currentChunk: z.number().int().nonnegative().nullable(), language: languageCodeSchema.nullable(),
  attemptCount: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(), cancelRequestedAt: timestampSchema.nullable(),
  provider: z.string().nullable(), model: z.string().nullable(), activeVersionId: z.string().uuid().nullable(),
  failure: z.object({ code: z.string(), retryable: z.boolean() }).strict().nullable(),
  createdAt: timestampSchema, startedAt: timestampSchema.nullable(), completedAt: timestampSchema.nullable(),
}).strict()
export const transcriptRunDtoSchema = transcriptionRunDtoSchema
export type TranscriptionRunDto = z.infer<typeof transcriptionRunDtoSchema>
export type TranscriptRunDto = TranscriptionRunDto

export const paginationSchema = z.object({
  page: z.number().int().positive(), pageSize: z.number().int().positive().max(100),
  total: z.number().int().nonnegative(), hasMore: z.boolean(),
}).strict()
export const transcriptSegmentPageSchema = paginationSchema.extend({ segments: z.array(transcriptSegmentDtoSchema) }).strict()
export const transcriptVersionPageSchema = paginationSchema.extend({ versions: z.array(transcriptVersionDtoSchema) }).strict()
export const transcriptSegmentsPageSchema = transcriptSegmentPageSchema
export const transcriptVersionsPageSchema = transcriptVersionPageSchema
export type TranscriptSegmentPage = z.infer<typeof transcriptSegmentPageSchema>
export type TranscriptVersionPage = z.infer<typeof transcriptVersionPageSchema>

/** Manifest segments drop storage-only fields. Zod v4 cannot omit from a refined object, so the
 * storage-free shape is declared explicitly and keeps the same refinements that matter here. */
const manifestSegmentSchema = z.object({
  /** Stored segment identity, or null for a manifest built from segments that have no database row. */
  id: z.string().min(1).max(128).nullable(), ordinal: z.number().int().nonnegative(), startUs: microsecondsSchema, endUs: positiveMicrosecondsSchema,
  text: z.string().max(64_000), confidence: confidenceSchema.default(null), speakerLabel: speakerLabelSchema.nullable().default(null),
  words: z.array(transcriptWordSchema).max(20_000).default([]), uncertainBoundary: z.boolean().default(false),
  provenance: transcriptProvenanceSchema.default('provider'), revision: z.number().int().positive().default(1),
}).strict().superRefine((segment, ctx) => {
  if (segment.endUs <= segment.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Segment must have positive duration' })
})

/**
 * Versioned transcript manifest. Pure data: no URLs, object keys, credentials or provider payloads.
 * Segments must be ordered and non-overlapping, and must stay inside the source duration.
 */
export const transcriptManifestV1Schema = z.object({
  version: z.literal(TRANSCRIPT_MANIFEST_VERSION), kind: z.literal('transcript'),
  runId: z.string().uuid(), sourceAssetId: z.string().uuid(), versionId: z.string().uuid(),
  transcriptVersion: z.number().int().positive(), language: languageCodeSchema.nullable(),
  durationUs: positiveMicrosecondsSchema, generatedAt: timestampSchema, provenance: transcriptProvenanceSchema,
  counts: z.object({
    segments: z.number().int().nonnegative(), words: z.number().int().nonnegative(), chunks: z.number().int().nonnegative(),
  }).strict(),
  segments: z.array(manifestSegmentSchema).max(MAX_SEGMENTS),
}).strict().superRefine((manifest, ctx) => {
  if (manifest.counts.segments !== manifest.segments.length) ctx.addIssue({ code: 'custom', path: ['counts', 'segments'], message: 'Segment count mismatch' })
  if (manifest.counts.words !== manifest.segments.reduce((total, segment) => total + segment.words.length, 0)) ctx.addIssue({ code: 'custom', path: ['counts', 'words'], message: 'Word count mismatch' })
  let previousEnd = 0
  for (const [index, segment] of manifest.segments.entries()) {
    if (segment.startUs < previousEnd) ctx.addIssue({ code: 'custom', path: ['segments', index], message: 'Transcript segments overlap' })
    if (segment.endUs > manifest.durationUs) ctx.addIssue({ code: 'custom', path: ['segments', index], message: 'Segment is outside the source duration' })
    previousEnd = Math.max(previousEnd, segment.endUs)
  }
})
export const transcriptManifestSchema = transcriptManifestV1Schema
export type TranscriptManifestV1 = z.infer<typeof transcriptManifestV1Schema>

/**
 * Overlap retrieval window. A stored segment belongs to it iff
 * `segment.startUs < query.endUs && segment.endUs > query.startUs` (half-open intervals).
 */
export const overlapRetrievalSchema = z.object({
  startUs: microsecondsSchema, endUs: positiveMicrosecondsSchema,
  limit: z.number().int().positive().max(10_000).default(1000),
  cursor: z.string().min(1).max(256).nullable().default(null),
}).strict().superRefine((query, ctx) => {
  if (query.endUs <= query.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Overlap end must be after start' })
})
export const transcriptOverlapQuerySchema = overlapRetrievalSchema
export const overlapQuerySchema = overlapRetrievalSchema
export type OverlapRetrieval = z.infer<typeof overlapRetrievalSchema>

/** Flat cue shape handed to the export renderers: no identity, provenance or source-chunk leakage. */
export const exportSegmentSchema = z.object({
  startUs: microsecondsSchema, endUs: positiveMicrosecondsSchema, text: z.string(),
  speakerLabel: speakerLabelSchema.nullable().default(null),
  words: z.array(z.object({ startUs: microsecondsSchema, endUs: positiveMicrosecondsSchema, text: z.string() }).strict()).optional(),
}).strict().superRefine((segment, ctx) => {
  if (segment.endUs <= segment.startUs) ctx.addIssue({ code: 'custom', path: ['endUs'], message: 'Export segment must have positive duration' })
})
export const transcriptExportSegmentSchema = exportSegmentSchema
export type ExportSegment = z.infer<typeof exportSegmentSchema>

/** Key-sorted JSON, so a manifest hash never depends on object key insertion order. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, stable(entry)]))
  return value
}
export function canonicalTranscriptManifest(manifest: TranscriptManifestV1): string { return JSON.stringify(stable(manifest)) }
export const transcriptManifestCanonical = canonicalTranscriptManifest

const RUN_TRANSITIONS: Readonly<Record<TranscriptionRunState, readonly TranscriptionRunState[]>> = Object.freeze({
  queued: ['preparing_audio', 'cancelling', 'cancelled', 'failed'],
  preparing_audio: ['transcribing', 'cancelling', 'cancelled', 'failed'],
  transcribing: ['merging', 'cancelling', 'failed', 'outcome_unknown'],
  merging: ['validating', 'cancelling', 'failed'],
  validating: ['completed', 'completed_with_warnings', 'failed'],
  completed: [], completed_with_warnings: [],
  // Retry and resume both re-admit durable work: eligibility is decided by the per-chunk states,
  // so the run itself returns to `queued` and the scheduler works out what still needs a provider.
  failed: ['queued', 'preparing_audio', 'transcribing'],
  cancelling: ['cancelled', 'failed'],
  cancelled: ['queued'],
  outcome_unknown: ['transcribing', 'merging', 'failed'],
})
const CHUNK_TRANSITIONS: Readonly<Record<TranscriptionChunkState, readonly TranscriptionChunkState[]>> = Object.freeze({
  pending: ['queued', 'cancelled', 'skipped'],
  queued: ['running', 'failed', 'cancelled', 'skipped'],
  running: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: ['queued', 'cancelled'],
  cancelled: ['queued'],
  skipped: [],
})
export class TranscriptionTransitionError extends Error {
  constructor(public readonly from: string, public readonly to: string) { super(`INVALID_TRANSCRIPTION_TRANSITION:${from}->${to}`); this.name = 'TranscriptionTransitionError' }
}
export function assertTranscriptionRunTransition(from: TranscriptionRunState, to: TranscriptionRunState): void {
  if (from !== to && !RUN_TRANSITIONS[from].includes(to)) throw new TranscriptionTransitionError(from, to)
}
export function assertChunkTransition(from: TranscriptionChunkState, to: TranscriptionChunkState): void {
  if (from !== to && !CHUNK_TRANSITIONS[from].includes(to)) throw new TranscriptionTransitionError(from, to)
}
export const transcriptionRunTerminal = (state: TranscriptionRunState): boolean => ['completed', 'completed_with_warnings', 'failed', 'cancelled', 'outcome_unknown'].includes(state)
export const transcriptionRunActive = (state: TranscriptionRunState): boolean => ['queued', 'preparing_audio', 'transcribing', 'merging', 'validating', 'cancelling'].includes(state)
