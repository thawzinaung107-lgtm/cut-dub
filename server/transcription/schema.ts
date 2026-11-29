import { createHash } from 'node:crypto'
import { z } from 'zod'
import { analysisManifestSchema } from '../../shared/pipeline.js'
import {
  canonicalTranscriptManifest, overlapRetrievalSchema, transcriptExportFormatSchema, transcriptManifestV1Schema,
  transcriptionRunStateSchema, type TranscriptManifestV1,
} from '../../shared/transcription.js'

/**
 * Server-side transcription contracts: the HTTP request shapes the API accepts plus the two pure
 * validations the service performs before it trusts anything — a Phase 3C version-2 manifest audio
 * reference, and an already stored transcript manifest.
 *
 * Nothing here reads the database or the clock. Ownership itself is always proven by a SQL join in
 * the service; these schemas only establish that a payload is well formed and internally consistent.
 */

export class TranscriptSchemaError extends Error {
  constructor(public readonly code: string, public readonly detail?: string) { super(detail ? `${code}:${detail}` : code); this.name = 'TranscriptSchemaError' }
}

const uuid = z.string().uuid().transform((value) => value.toLowerCase())

/** Bounded page selector shared by list, segments and versions endpoints. */
const pageSchema = z.coerce.number().int().min(1).max(100_000)

/** Client-submitted transcription request. The source is named, never described: facts come from the manifest. */
export const transcriptionCreateRequestSchema = z.object({
  pipelineRunId: uuid,
  language: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).nullable().default(null),
}).strict()
export type TranscriptionCreateRequest = z.infer<typeof transcriptionCreateRequestSchema>

export const transcriptionIdempotencyKeySchema = uuid

export const transcriptionListQuerySchema = z.object({
  page: pageSchema.default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  state: z.enum(['active', 'terminal', 'all']).default('all'),
}).strict()
export type TranscriptionListQuery = z.infer<typeof transcriptionListQuerySchema>

export const transcriptSegmentPageQuerySchema = z.object({
  version: z.coerce.number().int().min(1).max(1_000_000).optional(),
  page: pageSchema.default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict()
export type TranscriptSegmentPageQuery = z.infer<typeof transcriptSegmentPageQuerySchema>

/** Manual edit. At least one field must change, and times stay integer microseconds. */
export const transcriptSegmentEditRequestSchema = z.object({
  text: z.string().trim().min(1).max(2000).optional(),
  startUs: z.number().int().nonnegative().safe().optional(),
  endUs: z.number().int().positive().safe().optional(),
  expectedRevision: z.number().int().positive().optional(),
}).strict()
  .refine((value) => value.text !== undefined || value.startUs !== undefined || value.endUs !== undefined, { message: 'An edit must change text or timing' })
  .refine((value) => value.startUs === undefined || value.endUs === undefined || value.endUs > value.startUs, { message: 'An edit must keep a positive duration' })
export type TranscriptSegmentEditRequest = z.infer<typeof transcriptSegmentEditRequestSchema>

export const transcriptionExportQuerySchema = z.object({
  format: transcriptExportFormatSchema,
  version: z.coerce.number().int().min(1).max(1_000_000).optional(),
}).strict()
export type TranscriptionExportQuery = z.infer<typeof transcriptionExportQuerySchema>

/** HTTP query form of the shared overlap window; numbers arrive as strings. */
export const transcriptOverlapQuerySchema = z.object({
  startUs: z.coerce.number().int().nonnegative().safe(),
  endUs: z.coerce.number().int().positive().safe(),
  limit: z.coerce.number().int().min(1).max(10_000).default(1000),
  cursor: z.string().min(1).max(256).nullable().default(null),
}).strict().refine((value) => value.endUs > value.startUs, { message: 'Overlap end must be after start' })
export type TranscriptOverlapQuery = z.infer<typeof transcriptOverlapQuerySchema>

export const transcriptionRunParamsSchema = z.object({ id: uuid }).strict()
export const transcriptionChunkParamsSchema = z.object({ id: uuid, chunkId: uuid }).strict()
export const transcriptionSegmentParamsSchema = z.object({ id: uuid, segmentId: uuid }).strict()
export const transcriptionVersionParamsSchema = z.object({ id: uuid, versionId: uuid }).strict()
export const transcriptionProjectParamsSchema = z.object({ projectId: uuid }).strict()

/** Parses with a stable error code; a malformed request never leaks schema internals to a client. */
export function parseTranscriptRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new TranscriptSchemaError('INVALID_TRANSCRIPT_REQUEST', parsed.error.issues[0]?.path.join('.'))
  return parsed.data
}

/** Server-side checksum of a canonical transcript manifest. Only the server hashes documents. */
export function transcriptManifestChecksum(manifest: TranscriptManifestV1): string {
  return createHash('sha256').update(canonicalTranscriptManifest(manifest)).digest('hex')
}

/**
 * Re-validates a stored manifest and its checksum. A mismatch means the row was written by a
 * different code path or an older contract, so it is reported rather than silently trusted.
 */
export function verifyTranscriptManifest(stored: unknown, checksum: string | null): { manifest: TranscriptManifestV1; checksum: string } {
  const parsed = transcriptManifestV1Schema.safeParse(stored)
  if (!parsed.success) throw new TranscriptSchemaError('TRANSCRIPT_MANIFEST_INVALID', parsed.error.issues[0]?.path.join('.'))
  const actual = transcriptManifestChecksum(parsed.data)
  if (checksum !== null && checksum !== actual) throw new TranscriptSchemaError('TRANSCRIPT_MANIFEST_CHECKSUM_MISMATCH')
  return { manifest: parsed.data, checksum: actual }
}

export interface TranscriptionSource {
  /** Phase 3C run id that produced the manifest. */
  pipelineRunId: string
  assetId: string
  audioArtifactId: string
  streamIndex: number
  sourceStartUs: number
  sourceDurationUs: number
  durationUs: number
}

/**
 * Validates the version-2 pipeline manifest a transcription run consumes and extracts the exact audio
 * reference. A manifest without an audio artifact, or whose artifact disagrees with its own selected
 * stream, is a conflict — never a guess. Ownership of all three ids is proven separately in SQL.
 */
export function transcriptionSourceFromPipelineManifest(raw: unknown): TranscriptionSource {
  const parsed = analysisManifestSchema.safeParse(raw)
  if (!parsed.success) throw new TranscriptSchemaError('TRANSCRIPT_MANIFEST_UNREADY', parsed.error.issues[0]?.path.join('.'))
  const manifest = parsed.data
  const audio = manifest.audio
  if (!audio) throw new TranscriptSchemaError('TRANSCRIPT_AUDIO_MISSING')
  if (manifest.source.selectedAudioStreamIndex === null) throw new TranscriptSchemaError('TRANSCRIPT_MANIFEST_UNREADY', 'selectedAudioStreamIndex')
  if (audio.streamIndex !== manifest.source.selectedAudioStreamIndex) throw new TranscriptSchemaError('TRANSCRIPT_MANIFEST_UNREADY', 'streamMismatch')
  return {
    pipelineRunId: manifest.runId, assetId: manifest.source.assetId, audioArtifactId: audio.artifactId,
    streamIndex: audio.streamIndex, sourceStartUs: manifest.source.selectedAudioStartUs ?? 0,
    sourceDurationUs: audio.durationUs, durationUs: manifest.source.durationUs,
  }
}

/** Terminal run states, exported so routes and the studio agree on which runs accept no more work. */
export const TRANSCRIPT_TERMINAL_STATES = transcriptionRunStateSchema.options.filter((state) => ['completed', 'completed_with_warnings', 'failed', 'cancelled', 'outcome_unknown'].includes(state))

/** Canonical shared overlap window validator, re-exported for callers that already have numbers. */
export const transcriptOverlapWindowSchema = overlapRetrievalSchema
