import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { formatUsd } from '../../shared/ai.js'
import { pool } from '../../db/client.js'
import { analysisManifestSchema } from '../../shared/pipeline.js'
import {
  TRANSCRIPTION_RUN_STATES, TRANSCRIPTION_CHUNK_STATES, transcriptExportFormatSchema, languageCodeSchema,
  transcriptionRunTerminal, type TranscriptionRunState, type TranscriptionChunkState,
  type TranscriptVersionState, type TranscriptProvenance, type TranscriptVersion, type TranscriptSegmentDto,
} from '../../shared/transcription.js'
import { planAudioChunks, ChunkPlanError } from './chunking.js'
import { exportTranscript } from './export.js'
import { transcriptionCostMicros } from './accounting.js'
/**
 * Persistence and authorization for Phase 4B transcription. Ownership is always derived from the
 * authenticated user through project -> source media -> pipeline job/artifact; no client-supplied
 * object key, artifact id, timestamp, provider or limit is ever trusted.
 *
 * State vocabulary, provenance and the wire DTOs come from `shared/transcription.ts`; this module
 * owns only their persistence, so there is exactly one definition of each contract.
 */
export const TRANSCRIPT_RUN_STATES = TRANSCRIPTION_RUN_STATES
export const TRANSCRIPT_CHUNK_STATES = TRANSCRIPTION_CHUNK_STATES
export type { TranscriptionRunState, TranscriptionChunkState, TranscriptVersionState, TranscriptProvenance }

export class TranscriptionError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 413 | 429 | 503, public readonly code: string) { super(code); this.name = 'TranscriptionError' }
}

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
/**
 * The client names a pipeline run, optionally a language, and must explicitly consent to sending the
 * audio to the provider it was shown. `expectedProviderId` makes the consent specific: if the
 * operator's route changed between estimate and start, the request is refused instead of silently
 * shipping media somewhere the user never approved.
 */
export const transcriptionCreateSchema = z.object({
  pipelineRunId: uuid,
  language: languageCodeSchema.nullable().default(null),
  consent: z.literal(true),
  expectedProviderId: uuid.nullable().default(null),
}).strict()
export const transcriptionListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  state: z.enum(['active', 'terminal', 'all']).default('all'),
}).strict()
export const transcriptSegmentQuerySchema = z.object({
  version: z.coerce.number().int().min(1).max(1000000).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict()
/** PATCH body for one segment. Identity, ordinal, provenance and revision are assigned by the server. */
export const transcriptSegmentEditRequestSchema = z.object({
  text: z.string().trim().min(1).max(2000).optional(),
  startUs: z.number().int().nonnegative().safe().optional(),
  endUs: z.number().int().positive().safe().optional(),
  speaker: z.string().trim().min(1).max(120).nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
}).strict().refine((value) => value.text !== undefined || value.startUs !== undefined || value.endUs !== undefined || value.speaker !== undefined, { message: 'empty edit' })
export const transcriptExportQuerySchema = z.object({ format: transcriptExportFormatSchema, version: z.coerce.number().int().min(1).max(1000000).optional() }).strict()

export interface RunRow {
  id: string; owner_id: string; project_id: string; source_asset_id: string; manifest_run_id: string; audio_artifact_id: string
  selected_audio_stream_index: number; source_start_us: string; source_duration_us: string; requested_language: string | null
  detected_language: string | null; contract_version: number; output_schema_version: number; state: TranscriptionRunState; progress: number
  chunk_count: number; completed_chunk_count: number; current_chunk: number | null; idempotency_key: string; execution_key: string
  dispatch_generation: number; available_at: Date; queue_job_id: string | null; lease_token: string | null; lease_expires_at: Date | null
  heartbeat_at: Date | null; cancel_requested_at: Date | null; failure_code: string | null; failure_retryable: boolean
  attempt_count: number; max_attempts: number; active_version_id: string | null; provider_id: string | null; provider_name: string | null; model_id: string | null
  manifest: Record<string, unknown> | null; manifest_checksum: string | null
  created_at: Date; started_at: Date | null; completed_at: Date | null
}
export interface ChunkRow {
  id: string; run_id: string; ordinal: number; source_start_us: string; source_end_us: string
  request_start_us: string; request_end_us: string; checksum: string; state: TranscriptionChunkState
  attempt_count: number; max_attempts: number; segment_count: number; error_code: string | null; retryable: boolean
  lease_token: string | null; lease_expires_at: Date | null; created_at: Date; completed_at: Date | null
}
export interface VersionRow {
  id: string; run_id: string; version: number; state: TranscriptVersionState; provenance: TranscriptProvenance
  segment_count: number; word_count: number; language: string | null; checksum: string | null
  created_by: string | null; restored_from_version_id: string | null; created_at: Date
}
export interface SegmentRow {
  id: string; version_id: string; chunk_id: string | null; ordinal: number; start_us: string; end_us: string
  text: string; confidence: string | null; speaker_label: string | null; provenance: TranscriptProvenance
  revision: number; words: readonly unknown[]; uncertain_boundary: boolean; created_at: Date; updated_at: Date
}
/** Route limits and pricing for the transcription capability; a run is planned against these, never defaults. */
export interface ProviderLimits {
  providerId: string; providerName: string; modelId: string
  maxAudioBytes: number | null; maxAudioSeconds: number | null
  supportedAudioFormats: string[] | null; supportedLanguages: string[] | null
  audioCostPerMinute: string | null; pricingCurrency: string | null
  supportsLanguageDetection: boolean; supportsDiarization: boolean
}

/** PostgreSQL returns int8/numeric as text; every microsecond value crosses the wire numerically. */
const us = (value: string | number) => Number(value)
const iso = (value: Date | null | undefined) => value?.toISOString() ?? null
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function tx<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout='500ms'")
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === '55P03' || code === '40P01') throw new TranscriptionError(503, 'TRANSCRIPT_BUSY')
    if (code === '23505') throw new TranscriptionError(409, 'TRANSCRIPT_ACTIVE_LIMIT')
    throw error
  } finally { client.release() }
}

/** Ownership is a join, never a column comparison the caller supplies. */
async function ownedRun(client: PoolClient, ownerId: string, runId: string, lock = false): Promise<RunRow> {
  const { rows: [run] } = await client.query<RunRow>(`SELECT r.* FROM transcription_runs r JOIN projects p ON p.id=r.project_id AND p.owner_id=r.owner_id AND p.deleted_at IS NULL AND p.archived_at IS NULL JOIN media_assets a ON a.id=r.source_asset_id AND a.owner_id=r.owner_id AND a.deleted_at IS NULL WHERE r.id=$1 AND r.owner_id=$2${lock ? ' FOR UPDATE OF r' : ''}`, [runId, ownerId])
  if (!run) throw new TranscriptionError(404, 'TRANSCRIPT_NOT_FOUND')
  return run
}
async function runChunks(client: PoolClient, runId: string): Promise<ChunkRow[]> {
  const { rows } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal,id', [runId])
  return rows
}
export function chunkDto(row: ChunkRow) {
  return { id: row.id, ordinal: row.ordinal, state: row.state, attemptCount: row.attempt_count, maxAttempts: row.max_attempts, sourceStartUs: us(row.source_start_us), sourceEndUs: us(row.source_end_us), segmentCount: row.segment_count, error: row.error_code ? { code: row.error_code, retryable: row.retryable } : null }
}
/** Conforms to `transcriptVersionSchema`; `checksum` stays null until a consumer records one. */
export function versionDto(row: VersionRow): TranscriptVersion {
  return { id: row.id, runId: row.run_id, version: row.version, state: row.state, provenance: row.provenance, segmentCount: row.segment_count, language: row.language as TranscriptVersion['language'], checksum: row.checksum, createdAt: row.created_at.toISOString(), createdBy: row.created_by, restoredFromVersionId: row.restored_from_version_id }
}
/** Conforms to `transcriptSegmentDtoSchema`: the stored `speaker_label` column is exposed as `speaker`. */
export function segmentDto(row: SegmentRow): TranscriptSegmentDto {
  return { id: row.id, versionId: row.version_id, ordinal: row.ordinal, startUs: us(row.start_us), endUs: us(row.end_us), text: row.text, speaker: row.speaker_label, confidence: row.confidence === null ? null : Number(row.confidence), provenance: row.provenance, revision: row.revision, editedAt: row.updated_at.toISOString() }
}
export interface TranscriptionRunView {
  id: string; projectId: string; sourceAssetId: string; manifestRunId: string; audioArtifactId: string
  selectedAudioStreamIndex: number; contractVersion: number; outputSchemaVersion: number
  language: string | null; detectedLanguage: string | null; state: TranscriptionRunState; progress: number
  chunkCount: number; completedChunks: number; failedChunks: number; currentChunk: number | null
  attemptCount: number; maxAttempts: number; provider: string | null; model: string | null
  cancelRequestedAt: string | null; failure: { code: string; retryable: boolean } | null
  activeVersionId: string | null; createdAt: string; startedAt: string | null; completedAt: string | null
}
export function runDto(row: RunRow, rows: ChunkRow[]): TranscriptionRunView {
  const running = rows.find((chunk) => chunk.state === 'running')
  return {
    id: row.id, projectId: row.project_id, sourceAssetId: row.source_asset_id, manifestRunId: row.manifest_run_id,
    audioArtifactId: row.audio_artifact_id, selectedAudioStreamIndex: row.selected_audio_stream_index,
    contractVersion: row.contract_version, outputSchemaVersion: row.output_schema_version,
    language: row.requested_language, detectedLanguage: row.detected_language,
    state: row.state, progress: row.state === 'completed' || row.state === 'completed_with_warnings' ? 100 : row.progress,
    chunkCount: row.chunk_count, completedChunks: row.completed_chunk_count, failedChunks: rows.filter((chunk) => chunk.state === 'failed').length,
    currentChunk: running ? running.ordinal + 1 : row.current_chunk, attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
    provider: row.provider_name, model: row.model_id, cancelRequestedAt: iso(row.cancel_requested_at),
    failure: row.failure_code ? { code: row.failure_code, retryable: row.failure_retryable } : null,
    activeVersionId: row.active_version_id, createdAt: row.created_at.toISOString(), startedAt: iso(row.started_at), completedAt: iso(row.completed_at),
  }
}
async function runDetail(client: PoolClient, row: RunRow) { return runDto(row, await runChunks(client, row.id)) }
/** One query for a whole page of runs; list views must not issue a chunk SELECT per run. */
async function runDetails(client: PoolClient, rows: RunRow[]): Promise<TranscriptionRunView[]> {
  if (!rows.length) return []
  const { rows: chunks } = await client.query<ChunkRow & { run_id: string }>('SELECT * FROM transcription_chunks WHERE run_id = ANY($1) ORDER BY ordinal,id', [rows.map((row) => row.id)])
  const byRun = new Map<string, ChunkRow[]>()
  for (const chunk of chunks) {
    const group = byRun.get(chunk.run_id)
    if (group) group.push(chunk)
    else byRun.set(chunk.run_id, [chunk])
  }
  return rows.map((row) => runDto(row, byRun.get(row.id) ?? []))
}

interface ValidatedSource {
  manifest: Record<string, unknown>; assetId: string; audioArtifactId: string; streamIndex: number
  sourceStartUs: number; sourceDurationUs: number; audioSizeBytes: number; audioMime: string; checksum: string
}
/**
 * The only source of truth for a transcription request: a completed Phase 3C version-2 manifest for
 * this owner's live project, plus its ready private audio artifact. A manifest that exists but is not
 * transcription-ready is a conflict, never a silent retry.
 */
async function validateSource(client: PoolClient, ownerId: string, projectId: string, pipelineRunId: string): Promise<ValidatedSource> {
  const { rows: [row] } = await client.query<{ manifest: unknown; source_asset_id: string }>(
    `SELECT m.manifest,r.source_asset_id FROM pipeline_manifests m
       JOIN pipeline_runs r ON r.id=m.run_id AND r.owner_id=$1 AND r.project_id=$2
       JOIN projects p ON p.id=r.project_id AND p.owner_id=$1 AND p.deleted_at IS NULL AND p.archived_at IS NULL
       JOIN media_assets a ON a.id=r.source_asset_id AND a.owner_id=$1 AND a.deleted_at IS NULL
      WHERE m.run_id=$3 AND r.state IN ('completed','completed_with_warnings')`, [ownerId, projectId, pipelineRunId])
  if (!row) throw new TranscriptionError(404, 'TRANSCRIPT_MANIFEST_NOT_FOUND')
  const parsed = analysisManifestSchema.safeParse(row.manifest)
  if (!parsed.success || parsed.data.runId !== pipelineRunId || parsed.data.source.assetId !== row.source_asset_id) throw new TranscriptionError(409, 'TRANSCRIPT_MANIFEST_UNREADY')
  const audio = parsed.data.audio
  // The manifest's own rules require a selected stream and an audio artifact; a manifest whose audio
  // reference disagrees with the selected stream is contradictory, so refuse it rather than guess.
  if (!audio || parsed.data.source.selectedAudioStreamIndex === null || audio.streamIndex !== parsed.data.source.selectedAudioStreamIndex) throw new TranscriptionError(409, 'TRANSCRIPT_MANIFEST_UNREADY')
  const { rows: [artifact] } = await client.query<{ size_bytes: string; mime_type: string }>(
    `SELECT g.size_bytes,g.mime_type FROM processing_generated_artifacts g
       JOIN processing_jobs j ON j.id=g.job_id AND j.owner_id=$1 AND j.project_id=$2 AND j.asset_id=$3
      WHERE g.id=$4 AND g.owner_id=$1 AND g.status='ready' AND g.kind='audio'`, [ownerId, projectId, row.source_asset_id, audio.artifactId])
  if (!artifact) throw new TranscriptionError(409, 'TRANSCRIPT_AUDIO_MISSING')
  return {
    manifest: parsed.data as unknown as Record<string, unknown>, assetId: row.source_asset_id,
    audioArtifactId: audio.artifactId, streamIndex: audio.streamIndex,
    sourceStartUs: parsed.data.source.selectedAudioStartUs ?? 0, sourceDurationUs: audio.durationUs,
    audioSizeBytes: us(artifact.size_bytes), audioMime: artifact.mime_type, checksum: digest(parsed.data),
  }
}

/** The routed speech-to-text model, or a capability error. Chunking and consent use its identity. */
async function providerLimits(client: PoolClient, language: string | null): Promise<ProviderLimits> {
  const { rows: [row] } = await client.query<{
    provider_id: string; provider_name: string; model_id: string; max_audio_bytes: string | null; max_audio_seconds: number | null
    supported_audio_formats: string[] | null; supported_languages: string[] | null; audio_cost_per_minute: string | null; pricing_currency: string | null
    supports_language_detection: boolean; supports_diarization: boolean
  }>(
    `SELECT p.id AS provider_id,p.name AS provider_name,m.model_id,m.max_audio_bytes,m.max_audio_seconds,m.supported_audio_formats,m.supported_languages,
            m.audio_cost_per_minute,m.pricing_currency,m.supports_language_detection,m.supports_diarization
       FROM ai_capability_routes r
       JOIN ai_models m ON m.id=r.primary_model_id AND m.enabled AND m.capabilities @> ARRAY['speech_to_text']::text[]
       JOIN ai_providers p ON p.id=m.provider_id AND p.enabled
      WHERE r.purpose='transcription' AND r.enabled
      ORDER BY m.priority LIMIT 1`)
  if (!row) throw new TranscriptionError(409, 'TRANSCRIPT_PROVIDER_UNAVAILABLE')
  // A declared language allowlist is authoritative; an empty or absent list means the model declares none.
  if (language && row.supported_languages?.length && !row.supported_languages.map((value) => value.toLowerCase()).includes(language)) throw new TranscriptionError(409, 'TRANSCRIPT_LANGUAGE_UNSUPPORTED')
  return {
    providerId: row.provider_id, providerName: row.provider_name, modelId: row.model_id,
    maxAudioBytes: row.max_audio_bytes === null ? null : us(row.max_audio_bytes), maxAudioSeconds: row.max_audio_seconds,
    supportedAudioFormats: row.supported_audio_formats, supportedLanguages: row.supported_languages,
    audioCostPerMinute: row.audio_cost_per_minute, pricingCurrency: row.pricing_currency,
    supportsLanguageDetection: row.supports_language_detection, supportsDiarization: row.supports_diarization,
  }
}

export async function createTranscription(ownerId: string, projectId: string, idempotencyKey: string, body: unknown) {
  const parsed = transcriptionCreateSchema.safeParse(body)
  if (!parsed.success) throw new TranscriptionError(400, 'INVALID_TRANSCRIPT_REQUEST')
  return tx(async (client) => {
    const project = await client.query('SELECT id FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE', [projectId, ownerId])
    if (!project.rowCount) throw new TranscriptionError(404, 'PROJECT_NOT_FOUND')
    // The owner row serializes idempotent replays and active-run admission across projects.
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
    const { rows: [previous] } = await client.query<RunRow>('SELECT * FROM transcription_runs WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, idempotencyKey])
    if (previous) {
      if (previous.project_id !== projectId || previous.manifest_run_id !== parsed.data.pipelineRunId || previous.requested_language !== parsed.data.language) throw new TranscriptionError(409, 'IDEMPOTENCY_CONFLICT')
      return { run: await runDetail(client, previous), replayed: true }
    }
    const validated = await validateSource(client, ownerId, projectId, parsed.data.pipelineRunId)
    const limits = await providerLimits(client, parsed.data.language)
    // Consent is specific to the provider the caller was shown. A route change between estimate and
    // start means the audio would go somewhere the user never approved, so refuse instead of guessing.
    if (parsed.data.expectedProviderId !== null && parsed.data.expectedProviderId !== limits.providerId) throw new TranscriptionError(409, 'TRANSCRIPT_PROVIDER_CHANGED')
    let plan
    try {
      plan = planAudioChunks({
        sourceDurationUs: validated.sourceDurationUs, sourceStartUs: validated.sourceStartUs,
        sourceSizeBytes: validated.audioSizeBytes, audioFormat: { mimeType: validated.audioMime },
        provider: { maxBytes: limits.maxAudioBytes, maxDurationUs: limits.maxAudioSeconds === null ? null : limits.maxAudioSeconds * 1_000_000, supportedFormats: limits.supportedAudioFormats ?? [] },
        checksumSeed: `${parsed.data.pipelineRunId}:${validated.audioArtifactId}`,
      })
    } catch (error) {
      if (!(error instanceof ChunkPlanError)) throw error
      // An unreachable provider ceiling or rejected audio format is a capability problem, not a crash.
      throw new TranscriptionError(409, error.code === 'format_unsupported' ? 'TRANSCRIPT_FORMAT_UNSUPPORTED' : 'TRANSCRIPT_PROVIDER_LIMIT')
    }
    // Deterministic execution identity: identical inputs can never be admitted as two live runs.
    const executionKey = digest({ ownerId, projectId, pipelineRunId: parsed.data.pipelineRunId, audioArtifactId: validated.audioArtifactId, startUs: validated.sourceStartUs, durationUs: validated.sourceDurationUs, language: parsed.data.language })
    // Dispatch generation changes after each delivery, so it cannot serve as a durable admission
    // identity. Replay already-admitted source/language/provider work even under a new request key.
    const { rows: [existing] } = await client.query<RunRow>(
      'SELECT * FROM transcription_runs WHERE owner_id=$1 AND execution_key=$2 AND provider_id=$3 AND model_id=$4 ORDER BY created_at DESC LIMIT 1',
      [ownerId, executionKey, limits.providerId, limits.modelId])
    if (existing) return { run: await runDetail(client, existing), replayed: true }
    const { rows: [run] } = await client.query<RunRow>(
      `INSERT INTO transcription_runs(owner_id,project_id,source_asset_id,manifest_run_id,audio_artifact_id,selected_audio_stream_index,source_start_us,source_duration_us,requested_language,contract_version,output_schema_version,state,progress,chunk_count,completed_chunk_count,idempotency_key,execution_key,dispatch_generation,provider_name,provider_id,model_id,manifest,manifest_checksum)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,1,'queued',0,$10,0,$11,$12,1,$13,$14,$15,$16,$17) RETURNING *`,
      [ownerId, projectId, validated.assetId, parsed.data.pipelineRunId, validated.audioArtifactId, validated.streamIndex, validated.sourceStartUs, validated.sourceDurationUs, parsed.data.language, plan.length, idempotencyKey, executionKey, limits.providerName, limits.providerId, limits.modelId, JSON.stringify(validated.manifest), validated.checksum])
    // Chunks begin `pending`: the run holds the durable dispatch intent, and a claimed run promotes
    // exactly one pending chunk to `running`, so a chunk is never "queued" without a live claim.
    for (const chunk of plan) {
      await client.query(
        `INSERT INTO transcription_chunks(id,run_id,ordinal,source_start_us,source_end_us,request_start_us,request_end_us,checksum,state,attempt_count,max_attempts,segment_count)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',0,3,0)`,
        [randomUUID(), run.id, chunk.ordinal, chunk.sourceStartUs, chunk.sourceEndUs, chunk.requestStartUs, chunk.requestEndUs, chunk.checksum])
    }
    await enqueue(client, run)
    await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,'created',$2)", [run.id, JSON.stringify({ chunks: plan.length, provider: limits.providerName, model: limits.modelId })])
    return { run: await runDetail(client, run), replayed: false }
  })
}

/** The transactional dispatch intent. Redis only ever delivers what this row records. */
async function enqueue(client: PoolClient, run: RunRow, delayMs = 0) {
  await client.query(
    `INSERT INTO transcription_outbox(run_id,generation,available_at) VALUES($1,$2,now()+($3::double precision*interval '1 millisecond'))
     ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL`,
    [run.id, run.dispatch_generation, delayMs])
}

export async function listTranscriptions(ownerId: string, projectId: string, page: number, pageSize: number, state: 'active' | 'terminal' | 'all') {
  return tx(async (client) => {
    const project = await client.query('SELECT id FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL', [projectId, ownerId])
    if (!project.rowCount) throw new TranscriptionError(404, 'PROJECT_NOT_FOUND')
    const clause = state === 'active' ? " AND r.state IN ('queued','preparing_audio','transcribing','merging','validating','cancelling')" : state === 'terminal' ? " AND r.state IN ('completed','completed_with_warnings','failed','cancelled','outcome_unknown')" : ''
    const { rows } = await client.query<RunRow>(`SELECT r.* FROM transcription_runs r JOIN projects p ON p.id=r.project_id AND p.owner_id=r.owner_id AND p.deleted_at IS NULL AND p.archived_at IS NULL JOIN media_assets a ON a.id=r.source_asset_id AND a.owner_id=r.owner_id AND a.deleted_at IS NULL WHERE r.owner_id=$1 AND r.project_id=$2${clause} ORDER BY r.created_at DESC,r.id DESC LIMIT $3 OFFSET $4`, [ownerId, projectId, pageSize, (page - 1) * pageSize])
    const { rows: [total] } = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM transcription_runs r WHERE r.owner_id=$1 AND r.project_id=$2${clause}`, [ownerId, projectId])
    const runs = await runDetails(client, rows)
    return { runs, total: us(total.count), page, pageSize }
  })
}

export async function getTranscription(ownerId: string, id: string) {
  return tx(async (client) => ({ run: await runDetail(client, await ownedRun(client, ownerId, id)) }))
}
/** Progress is the same durable projection; there is no cached or timer-derived percentage. */
export const getTranscriptionProgress = getTranscription

export async function cancelTranscription(ownerId: string, id: string) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id, true)
    if (transcriptionRunTerminal(run.state)) throw new TranscriptionError(409, 'TRANSCRIPT_NOT_CANCELLABLE')
    if (run.state === 'queued') {
      // Nothing has reached a provider yet, so unstarted work is cancelled immediately.
      await client.query("UPDATE transcription_chunks SET state='cancelled',completed_at=now(),updated_at=now() WHERE run_id=$1 AND state IN ('pending','queued')", [id])
      await client.query("UPDATE transcription_runs SET state='cancelled',cancel_requested_at=now(),completed_at=now(),progress=0,lease_token=NULL,lease_expires_at=NULL,current_chunk=NULL WHERE id=$1", [id])
      await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [id])
      await client.query("INSERT INTO transcription_events(run_id,event_type) VALUES($1,'cancelled')", [id])
    } else {
      // A provider call may be in flight; the worker observes the request and finalizes under its lease.
      await client.query("UPDATE transcription_runs SET state='cancelling',cancel_requested_at=now() WHERE id=$1", [id])
      await client.query("INSERT INTO transcription_events(run_id,event_type) VALUES($1,'cancel_requested')", [id])
    }
    return { run: await runDetail(client, await ownedRun(client, ownerId, id)) }
  })
}

/** Re-admits only eligible unfinished chunks; committed chunks and transcript versions are retained. */
async function reopen(ownerId: string, id: string, states: TranscriptionChunkState[]) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id, true)
    if (run.state === 'completed' || run.state === 'completed_with_warnings') throw new TranscriptionError(409, 'TRANSCRIPT_NOT_RETRYABLE')
    const { rows: eligible } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE run_id=$1 AND state = ANY($2::text[]) ORDER BY ordinal FOR UPDATE', [id, states])
    if (!eligible.length) throw new TranscriptionError(409, 'TRANSCRIPT_NOT_RETRYABLE')
    for (const chunk of eligible) {
      await client.query("UPDATE transcription_chunks SET state='queued',error_code=NULL,retryable=false,lease_token=NULL,lease_expires_at=NULL,completed_at=NULL,updated_at=now() WHERE id=$1", [chunk.id])
    }
    const { rows: [updated] } = await client.query<RunRow>("UPDATE transcription_runs SET state='queued',failure_code=NULL,failure_retryable=false,cancel_requested_at=NULL,completed_at=NULL,started_at=NULL,current_chunk=NULL,progress=$2,dispatch_generation=dispatch_generation+1,available_at=now() WHERE id=$1 RETURNING *", [id, Math.floor(run.completed_chunk_count * 100 / Math.max(1, run.chunk_count))])
    await enqueue(client, updated)
    await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,'retry_requested',$2)", [id, JSON.stringify({ chunks: eligible.map((chunk) => chunk.ordinal) })])
    return { run: await runDetail(client, await ownedRun(client, ownerId, id)), retried: eligible.map((chunk) => chunk.id) }
  })
}
export const retryTranscription = (ownerId: string, id: string) => reopen(ownerId, id, ['failed'])
export const resumeTranscription = (ownerId: string, id: string) => reopen(ownerId, id, ['failed', 'cancelled'])

export async function retryTranscriptionChunk(ownerId: string, id: string, chunkId: string) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id, true)
    if (run.state === 'completed' || run.state === 'completed_with_warnings') throw new TranscriptionError(409, 'TRANSCRIPT_NOT_RETRYABLE')
    const { rows: [chunk] } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE id=$1 AND run_id=$2 FOR UPDATE', [chunkId, id])
    if (!chunk) throw new TranscriptionError(404, 'TRANSCRIPT_CHUNK_NOT_FOUND')
    if (chunk.state !== 'failed' && chunk.state !== 'cancelled') throw new TranscriptionError(409, 'TRANSCRIPT_CHUNK_NOT_RETRYABLE')
    await client.query("UPDATE transcription_chunks SET state='queued',error_code=NULL,retryable=false,lease_token=NULL,lease_expires_at=NULL,completed_at=NULL,updated_at=now() WHERE id=$1", [chunkId])
    const { rows: [updated] } = await client.query<RunRow>("UPDATE transcription_runs SET state='queued',failure_code=NULL,failure_retryable=false,cancel_requested_at=NULL,completed_at=NULL,dispatch_generation=dispatch_generation+1,available_at=now() WHERE id=$1 RETURNING *", [id])
    await enqueue(client, updated)
    await client.query("INSERT INTO transcription_events(run_id,chunk_id,event_type) VALUES($1,$2,'chunk_retry_requested')", [id, chunkId])
    const { rows: [refreshed] } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE id=$1', [chunkId])
    return { run: await runDetail(client, await ownedRun(client, ownerId, id)), chunk: chunkDto(refreshed) }
  })
}

export async function listVersions(ownerId: string, id: string) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id)
    const { rows } = await client.query<VersionRow>('SELECT * FROM transcript_versions WHERE run_id=$1 ORDER BY version DESC', [run.id])
    return { versions: rows.map(versionDto), activeVersionId: run.active_version_id }
  })
}

/** Resolves a revision number, a version row id, or the run's own active version. Never guesses. */
async function versionOf(client: PoolClient, run: RunRow, selector: { revision?: number; versionId?: string }): Promise<VersionRow> {
  const args: unknown[] = [run.id]
  let where: string
  if (selector.versionId) { args.push(selector.versionId); where = 'id=$2' }
  else if (selector.revision !== undefined) { args.push(selector.revision); where = 'version=$2' }
  else if (run.active_version_id) { args.push(run.active_version_id); where = 'id=$2' }
  else throw new TranscriptionError(404, 'TRANSCRIPT_VERSION_NOT_FOUND')
  const { rows: [row] } = await client.query<VersionRow>(`SELECT * FROM transcript_versions WHERE run_id=$1 AND ${where}`, args)
  if (!row) throw new TranscriptionError(404, 'TRANSCRIPT_VERSION_NOT_FOUND')
  return row
}

export async function listSegments(ownerId: string, id: string, revision: number | undefined, page: number, pageSize: number) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id)
    const version = await versionOf(client, run, { revision })
    const { rows } = await client.query<SegmentRow>('SELECT * FROM transcript_segments WHERE version_id=$1 ORDER BY start_us,end_us,id LIMIT $2 OFFSET $3', [version.id, pageSize, (page - 1) * pageSize])
    const { rows: [total] } = await client.query<{ count: string }>('SELECT count(*)::text AS count FROM transcript_segments WHERE version_id=$1', [version.id])
    return { segments: rows.map(segmentDto), total: us(total.count), page, pageSize, version: version.version }
  })
}

/** Appends the next immutable revision. Revisions are only ever added, never rewritten in place. */
async function appendVersion(client: PoolClient, runId: string, provenance: TranscriptProvenance, actorId: string, source: VersionRow | null): Promise<VersionRow> {
  // Callers hold the run row lock, so the max(version) read cannot race a competing append.
  const { rows: [next] } = await client.query<{ version: number }>('SELECT coalesce(max(version),0)+1 AS version FROM transcript_versions WHERE run_id=$1', [runId])
  const { rows: [row] } = await client.query<VersionRow>(
    `INSERT INTO transcript_versions(run_id,version,state,provenance,segment_count,word_count,language,created_by,restored_from_version_id)
     VALUES($1,$2,'published',$3,0,0,$4,$5,$6) RETURNING *`,
    [runId, next.version, provenance, source?.language ?? null, actorId, source?.id ?? null])
  return row
}
async function finalizeVersion(client: PoolClient, versionId: string): Promise<VersionRow> {
  await client.query(
    `UPDATE transcript_versions SET segment_count=(SELECT count(*) FROM transcript_segments WHERE version_id=$1),
       word_count=(SELECT coalesce(sum(jsonb_array_length(words)),0) FROM transcript_segments WHERE version_id=$1),updated_at=now() WHERE id=$1`, [versionId])
  const { rows: [row] } = await client.query<VersionRow>('SELECT * FROM transcript_versions WHERE id=$1', [versionId])
  return row
}
const copyColumns = 'chunk_id,ordinal,start_us,end_us,text,confidence,speaker_label,provenance,revision,words,uncertain_boundary'

/**
 * An edit never rewrites the selected revision: it materialises a new manual revision from the old
 * one, so the provider original stays recoverable. `expectedRevision` fences a stale editor.
 */
export async function editSegment(ownerId: string, id: string, segmentId: string, body: unknown) {
  const parsed = transcriptSegmentEditRequestSchema.safeParse(body)
  if (!parsed.success) throw new TranscriptionError(400, 'INVALID_TRANSCRIPT_REQUEST')
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id, true)
    // Segment ids are revision-local. Always edit the active revision's row; otherwise a stale id
    // from the provider revision could be edited repeatedly and bypass optimistic concurrency.
    const { rows: [old] } = await client.query<SegmentRow>(
      'SELECT s.* FROM transcript_segments s JOIN transcription_runs r ON r.active_version_id=s.version_id WHERE r.id=$1 AND s.id=$2 FOR UPDATE OF s', [id, segmentId])
    if (!old) {
      // The id may belong to a superseded revision. That is a stale editor, not a missing segment, and
      // it must never silently edit an older row while the active revision says something else.
      const stale = await client.query('SELECT 1 FROM transcript_segments s JOIN transcript_versions v ON v.id=s.version_id WHERE v.run_id=$1 AND s.id=$2', [id, segmentId])
      if (stale.rowCount) throw new TranscriptionError(409, 'TRANSCRIPT_SEGMENT_CONFLICT')
      throw new TranscriptionError(404, 'TRANSCRIPT_SEGMENT_NOT_FOUND')
    }
    if (parsed.data.expectedRevision !== undefined && parsed.data.expectedRevision !== old.revision) throw new TranscriptionError(409, 'TRANSCRIPT_SEGMENT_CONFLICT')
    const startUs = parsed.data.startUs ?? us(old.start_us), endUs = parsed.data.endUs ?? us(old.end_us)
    const text = parsed.data.text ?? old.text, speaker = parsed.data.speaker === undefined ? old.speaker_label : parsed.data.speaker
    if (startUs < us(run.source_start_us) || endUs <= startUs || endUs > us(run.source_start_us) + us(run.source_duration_us)) throw new TranscriptionError(400, 'INVALID_TRANSCRIPT_REQUEST')
    const source = await versionOf(client, run, { versionId: old.version_id })
    const version = await appendVersion(client, id, 'manual', ownerId, source)
    // Word timings belong to the original text; an edited segment's stale words would misalign
    // word-level highlighting, so the edited row is recorded as unmeasured (empty array).
    const copiedColumns = copyColumns.split(',').map((column) => column === 'words' ? '\'[]\'::jsonb' : column === 'text' ? '$4' : column === 'start_us' ? '$2' : column === 'end_us' ? '$3' : column === 'speaker_label' ? '$6' : column === 'provenance' ? "'manual'" : column === 'revision' ? 'revision+1' : column).join(',')
    const { rows: [created] } = await client.query<SegmentRow>(
      `INSERT INTO transcript_segments(version_id,${copyColumns}) SELECT $1,${copiedColumns} FROM transcript_segments WHERE id=$5 RETURNING *`,
      [version.id, startUs, endUs, text, segmentId, speaker])
    // Every other row is copied unchanged, so an edit changes exactly one segment's fields.
    await client.query(`INSERT INTO transcript_segments(version_id,${copyColumns}) SELECT $1,${copyColumns} FROM transcript_segments WHERE version_id=$2 AND id<>$3`, [version.id, old.version_id, segmentId])
    await client.query('UPDATE transcription_runs SET active_version_id=$2,updated_at=now() WHERE id=$1', [id, version.id])
    await client.query(
      "INSERT INTO transcript_edits(run_id,version_id,actor_id,operation,segment_ids,detail) VALUES($1,$2,$3,$4,ARRAY[$5]::uuid[],$6)",
      [id, version.id, ownerId, parsed.data.text !== undefined || parsed.data.speaker !== undefined ? 'edit_text' : 'adjust_timing', segmentId, JSON.stringify({ fromVersionId: old.version_id, expectedRevision: parsed.data.expectedRevision ?? null })])
    return { version: versionDto(await finalizeVersion(client, version.id)), segment: segmentDto(created) }
  })
}

/** Restores an earlier revision by copying it forward; nothing is deleted or overwritten in place. */
export async function restoreVersion(ownerId: string, id: string, versionId: string) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id, true)
    const source = await versionOf(client, run, { versionId })
    const version = await appendVersion(client, id, 'derived', ownerId, source)
    await client.query(`INSERT INTO transcript_segments(version_id,${copyColumns}) SELECT $1,${copyColumns} FROM transcript_segments WHERE version_id=$2`, [version.id, source.id])
    await client.query('UPDATE transcription_runs SET active_version_id=$2,updated_at=now() WHERE id=$1', [id, version.id])
    await client.query(
      "INSERT INTO transcript_edits(run_id,version_id,actor_id,operation,detail) VALUES($1,$2,$3,'restore_version',$4)",
      [id, version.id, ownerId, JSON.stringify({ restoredFromVersionId: source.id, restoredVersion: source.version })])
    return { version: versionDto(await finalizeVersion(client, version.id)) }
  })
}

/** Exports exactly one revision; the caller receives the raw document plus its content metadata. */
export async function exportTranscription(ownerId: string, id: string, format: z.infer<typeof transcriptExportFormatSchema>, revision?: number) {
  return tx(async (client) => {
    const run = await ownedRun(client, ownerId, id)
    const version = await versionOf(client, run, { revision })
    const { rows } = await client.query<SegmentRow>('SELECT * FROM transcript_segments WHERE version_id=$1 ORDER BY start_us,end_us,id', [version.id])
    const body = exportTranscript({
      version: version.version, language: version.language,
      segments: rows.map((row) => ({ id: row.id, startUs: us(row.start_us), endUs: us(row.end_us), text: row.text, confidence: row.confidence === null ? null : Number(row.confidence), speaker: row.speaker_label, provenance: row.provenance })),
    }, { format, revision: version.version, language: version.language })
    return { body, version: version.version, language: version.language }
  })
}

/** Estimate only: no reservation, provider request, or audio read occurs. */
export async function estimateTranscription(ownerId: string, projectId: string, pipelineRunId: string, language: string | null) {
  return tx(async (client) => {
    const validated = await validateSource(client, ownerId, projectId, pipelineRunId)
    // Validate the language the caller will actually start with, so an estimate can never show a
    // provider and price for a request create would refuse (e.g. an unsupported language).
    const limits = await providerLimits(client, language)
    const audioSeconds = validated.sourceDurationUs / 1_000_000
    const micros = transcriptionCostMicros({ audio_cost_per_minute: limits.audioCostPerMinute, pricing_currency: limits.pricingCurrency }, audioSeconds)
    return {
      providerId: limits.providerId, providerName: limits.providerName, modelId: limits.modelId, audioSeconds,
      pricingConfigured: micros !== null, pricingCurrency: limits.pricingCurrency,
      estimatedCostUsd: micros === null ? null : formatUsd(micros), costBasis: micros === null ? 'no_pricing' as const : 'configured_pricing' as const,
      sourceDurationUs: validated.sourceDurationUs,
    }
  })
}
