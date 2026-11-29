import { randomUUID } from 'node:crypto'
import { Worker } from 'bullmq'
import type { Queue } from 'bullmq'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { getObjectStorage } from '../storage/index.js'
import type { ObjectStorage } from '../storage/types.js'
import { getAiConfig } from '../ai/config.js'
import { decryptCredential, getCredentialKeys } from '../ai/credentials.js'
import {
  capabilitiesFromModelProfile, createTranscriptionAdapter, TranscriptionAdapterError,
  type NormalizedTranscription, type TranscriptionProvider,
} from '../ai/transcription-adapters.js'
import { getDestinationPolicy } from '../ai/destination.js'
import { normalizeTranscriptSegments, type TranscriptSegment } from './chunking.js'
import { readChunkAudio, AudioSliceError, type ChunkAudio } from './audio.js'
import { mergeChunkSegments, type MergeChunk } from './merge.js'
import {
  createTranscriptionQueue, dispatchTranscriptionOutbox, getTranscriptionConfig, transcriptionRedisConnection,
  TRANSCRIPTION_QUEUE_NAME, type TranscriptionConfig, type TranscriptionQueuePayload,
} from './queue.js'
import { recordTranscriptionUsage, reserveTranscriptionBudget, settleTranscriptionBudget, transcriptionCostMicros } from './accounting.js'
import type { ChunkRow, RunRow } from './service.js'

/**
 * The transcription worker. PostgreSQL leases are authoritative; Redis only delivers. A provider call
 * is made against exactly one claimed chunk, and every result is committed under the lease token that
 * claimed it, so a duplicate or stale delivery can never write results or advance accounting twice.
 */
export interface TranscriptionRuntime { reconcile(): Promise<number>; close(): Promise<void>; closed: Promise<void> }
export interface TranscriptionProcessDependencies {
  /** Explicit test seam; production defaults to the configured private object store. */
  readonly storage?: ObjectStorage | null
  readonly signal?: AbortSignal
  readonly config?: TranscriptionConfig
}
interface ClaimedChunk {
  run: RunRow; chunk: ChunkRow; token: string; objectKey: string; etag: string; size: number; mimeType: string
  /** Source-timeline instant the stored audio artifact begins at, so slices keep original offsets. */
  artifactStartUs: number
  provider: Selection; config: TranscriptionConfig
}
interface Selection {
  provider: TranscriptionProvider; maxAudioBytes: number | null; maxAudioSeconds: number | null
  providerId: string; modelId: string; audioCostPerMinute: string | null; pricingCurrency: string | null
}
const toNumber = (value: string | number) => Number(value)

/**
 * A provider may answer with a full language name ("english") even when a code was requested. The
 * durable columns store a short code, so a non-code value is not coerced into a fake one.
 */
function languageCode(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^[A-Za-z]{2,3}$/.test(value.trim()) ? value.trim().toLowerCase() : null
}

/** The routed, enabled speech-to-text model. Its declared limits are enforced before any request. */
async function selectProvider(run: RunRow): Promise<Selection | null> {
  const { rows: [row] } = await pool.query<{
    provider_id: string; protocol: string; base_url: string; credential_ciphertext: string | null; request_timeout_ms: number
    model_id: string; max_audio_bytes: string | null; max_audio_seconds: number | null; audio_cost_per_minute: string | null; pricing_currency: string | null
    timestamp_granularity: 'none' | 'segment' | 'word' | 'character' | null; supports_diarization: boolean
  }>(
    `SELECT p.id AS provider_id,p.protocol,p.base_url,p.credential_ciphertext,p.request_timeout_ms,m.model_id,m.max_audio_bytes,m.max_audio_seconds,
            m.audio_cost_per_minute,m.pricing_currency,m.timestamp_granularity,m.supports_diarization
       FROM ai_models m
       JOIN ai_providers p ON p.id=m.provider_id AND p.enabled
      WHERE m.provider_id=$1 AND m.model_id=$2 AND m.enabled
        AND m.capabilities @> ARRAY['speech_to_text']::text[]
      LIMIT 1`, [run.provider_id, run.model_id])
  if (!row) return null
  // A stored credential that cannot be decrypted is an operator problem; never call without it.
  const credential = row.credential_ciphertext ? decryptCredential(row.credential_ciphertext, getCredentialKeys()) : null
  if (!credential && row.protocol !== 'mock_transcriptions') return null
  return {
    provider: {
      protocol: row.protocol as TranscriptionProvider['protocol'], baseUrl: row.base_url,
      apiKey: credential ?? 'MOCK_TEST_ONLY', modelId: row.model_id,
      requestTimeoutMs: row.request_timeout_ms,
      capabilities: capabilitiesFromModelProfile({ timestampGranularity: row.timestamp_granularity, supportsDiarization: row.supports_diarization }),
      // The operator's SSRF policy applies to a transcription endpoint exactly as it does to a text
      // endpoint: production leaves the allowlist empty, so only a public HTTPS destination passes.
      destinationPolicy: getDestinationPolicy(),
    },
    maxAudioBytes: row.max_audio_bytes === null ? null : toNumber(row.max_audio_bytes),
    maxAudioSeconds: row.max_audio_seconds,
    providerId: row.provider_id, modelId: row.model_id,
    audioCostPerMinute: row.audio_cost_per_minute, pricingCurrency: row.pricing_currency,
  }
}

/**
 * Claims the run generation and one workable chunk under a fenced token. A `pending` chunk is promoted
 * here (the run row is the durable dispatch intent), so no chunk is ever "queued" without a claim.
 */
async function claim(payload: TranscriptionQueuePayload, config: TranscriptionConfig): Promise<ClaimedChunk | null> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [run] } = await client.query<RunRow>("SELECT * FROM transcription_runs WHERE id=$1 AND state='queued' AND lease_token IS NULL AND dispatch_generation=$2 FOR UPDATE", [payload.runId, payload.generation])
    if (!run || run.cancel_requested_at) { await client.query('ROLLBACK'); return null }
    const liveSource = await client.query(
      `SELECT 1 FROM projects p JOIN project_media pm ON pm.project_id=p.id
         JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=p.owner_id
        WHERE p.id=$1 AND p.owner_id=$2 AND a.id=$3 AND p.deleted_at IS NULL
          AND p.archived_at IS NULL AND a.deleted_at IS NULL`, [run.project_id, run.owner_id, run.source_asset_id])
    if (!liveSource.rowCount) {
      await client.query("UPDATE transcription_runs SET state='failed',failure_code='TRANSCRIPT_SOURCE_MISSING',failure_retryable=false,completed_at=now() WHERE id=$1", [run.id])
      await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [run.id])
      await client.query('COMMIT')
      return null
    }
    const { rows: [chunk] } = await client.query<ChunkRow>("SELECT * FROM transcription_chunks WHERE run_id=$1 AND state IN ('pending','queued') ORDER BY ordinal FOR UPDATE SKIP LOCKED LIMIT 1", [run.id])
    if (!chunk) { await client.query('ROLLBACK'); return null }
    const { rows: [artifact] } = await client.query<{ object_key: string; etag: string | null; size_bytes: string; mime_type: string; metadata: Record<string, unknown> }>(
      `SELECT g.object_key,g.etag,g.size_bytes,g.mime_type,g.metadata FROM processing_generated_artifacts g
         JOIN processing_jobs j ON j.id=g.job_id AND j.owner_id=$1 AND j.project_id=$2 AND j.asset_id=$3
        WHERE g.id=$4 AND g.owner_id=$1 AND g.kind='audio' AND g.status='ready'`, [run.owner_id, run.project_id, run.source_asset_id, run.audio_artifact_id])
    const refuse = async (code: string) => {
      await client.query("UPDATE transcription_runs SET state='failed',failure_code=$2,failure_retryable=false,completed_at=now(),lease_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1", [run.id, code])
      await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [run.id])
      await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,'failed',$2)", [run.id, JSON.stringify({ code })])
      await client.query('COMMIT')
      return null
    }
    // A missing or deleted artifact is never a provider fault; fail closed before any request.
    if (!artifact?.etag) return refuse('TRANSCRIPT_AUDIO_MISSING')
    const provider = await selectProvider(run)
    if (!provider) return refuse('TRANSCRIPT_PROVIDER_UNAVAILABLE')
    const lease = "now()+($3::double precision*interval '1 millisecond')"
    const token = randomUUID()
    const { rows: [updated] } = await client.query<ChunkRow>(`UPDATE transcription_chunks SET state='running',attempt_count=attempt_count+1,lease_token=$2,lease_expires_at=${lease},started_at=coalesce(started_at,now()),updated_at=now() WHERE id=$1 RETURNING *`, [chunk.id, token, config.leaseMs])
    // A run's `attempt_count` counts run-level retries, never chunk deliveries: a long movie has many
    // chunks, and per-chunk attempt accounting already lives on the chunk row.
    await client.query(`UPDATE transcription_runs SET state='preparing_audio',current_chunk=$4,lease_token=$2,lease_expires_at=${lease},heartbeat_at=now(),started_at=coalesce(started_at,now()),updated_at=now() WHERE id=$1`, [run.id, token, config.leaseMs, updated.ordinal + 1])
    await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [run.id])
    await client.query("INSERT INTO transcription_events(run_id,chunk_id,event_type) VALUES($1,$2,'chunk_started')", [run.id, chunk.id])
    await client.query('COMMIT')
    return {
      run, chunk: updated, token, objectKey: artifact.object_key, etag: artifact.etag, size: toNumber(artifact.size_bytes), mimeType: artifact.mime_type,
      artifactStartUs: toNumber(run.source_start_us),
      provider, config,
    }
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/**
 * Reads only this chunk's bounded PCM span of the pinned artifact and wraps it in a fresh canonical
 * WAVE header. The whole artifact is never read, the source movie is never touched, and no byte
 * outside the chunk's request span leaves the server.
 */
async function readBytes(input: ClaimedChunk, dependencies: TranscriptionProcessDependencies, signal: AbortSignal): Promise<ChunkAudio> {
  const storage = dependencies.storage ?? getObjectStorage()
  if (!storage) throw new TranscriptionAdapterError('AI_PROVIDER_ERROR', true)
  const object = await storage.head(input.objectKey)
  if (!object || object.etag !== input.etag || object.size !== input.size) throw new TranscriptionAdapterError('AI_REQUEST_INVALID', false)
  try {
    return await readChunkAudio(storage, {
      key: input.objectKey, etag: input.etag, size: input.size, artifactStartUs: input.artifactStartUs,
      requestStartUs: toNumber(input.chunk.request_start_us), requestEndUs: toNumber(input.chunk.request_end_us),
      maxBytes: Math.min(input.provider.maxAudioBytes ?? input.config.maxAudioBytes, input.config.maxAudioBytes), signal,
    })
  } catch (error) {
    if (error instanceof AudioSliceError) throw new TranscriptionAdapterError('AI_REQUEST_INVALID', false)
    throw error
  }
}

/**
 * Provider seconds are relative to the sliced audio, which begins at `sliceStartUs` on the source
 * timeline (`request_start_us` after frame alignment). Conversion happens here and nowhere else, and
 * the chunk's request span is the hard bound, so a provider cannot place text on audio it never had.
 */
function mapSegments(result: NormalizedTranscription, chunk: ChunkRow, sliceStartUs: number, sliceEndUs: number): TranscriptSegment[] {
  return normalizeTranscriptSegments(result.segments.map((segment) => ({
    startUs: sliceStartUs + Math.round(segment.startSeconds * 1_000_000),
    endUs: sliceStartUs + Math.round(segment.endSeconds * 1_000_000),
    text: segment.text,
    ...(segment.words ? { words: segment.words.map((word) => ({
      startUs: sliceStartUs + Math.round(word.startSeconds * 1_000_000),
      endUs: sliceStartUs + Math.round(word.endSeconds * 1_000_000), text: word.word,
    })) } : {}),
    ...(segment.speaker === undefined ? {} : { speaker: segment.speaker }),
    chunkId: chunk.id,
    uncertainBoundary: false,
  })), { sourceStartUs: sliceStartUs, sourceEndUs: sliceEndUs })
}

async function failClaim(input: ClaimedChunk, error: unknown, sent: boolean): Promise<void> {
  const adapterError = error instanceof TranscriptionAdapterError ? error : null
  const code = adapterError?.code ?? 'TRANSCRIPT_WORKER_ERROR'
  const ambiguous = sent && (!adapterError || adapterError.status === null || adapterError.status >= 500 || adapterError.code === 'AI_RESPONSE_INVALID')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [run] } = await client.query<RunRow>('SELECT * FROM transcription_runs WHERE id=$1 AND lease_token=$2 FOR UPDATE', [input.run.id, input.token])
    if (!run) { await client.query('ROLLBACK'); return }
    const { rows: [current] } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE id=$1 AND lease_token=$2 FOR UPDATE', [input.chunk.id, input.token])
    if (!current) { await client.query('ROLLBACK'); return }
    const cancelled = run.cancel_requested_at !== null
    const retryable = !ambiguous && (adapterError?.retryable ?? !sent)
    const canRetry = retryable && !cancelled && current.attempt_count < current.max_attempts
    const state = ambiguous ? 'outcome_unknown' : cancelled ? 'cancelled' : canRetry ? 'queued' : 'failed'
    const failureCode = ambiguous ? 'TRANSCRIPT_OUTCOME_UNKNOWN' : code
    const delay = input.config.retryBaseMs * 2 ** Math.max(0, current.attempt_count - 1)
    await client.query(
      `UPDATE transcription_chunks SET state=$3,error_code=$4,retryable=$5,lease_token=NULL,lease_expires_at=NULL,
         completed_at=${canRetry ? 'NULL' : 'now()'},updated_at=now() WHERE id=$1 AND lease_token=$2`,
      [current.id, input.token, cancelled ? 'cancelled' : canRetry ? 'queued' : 'failed', failureCode, retryable || ambiguous])
    if (cancelled) await client.query("UPDATE transcription_chunks SET state='cancelled',completed_at=now() WHERE run_id=$1 AND state IN ('pending','queued')", [run.id])
    const { rows: [updated] } = await client.query<RunRow>(
      `UPDATE transcription_runs SET state=$2,failure_code=$3,failure_retryable=$4,lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,current_chunk=NULL,
         completed_at=${canRetry ? 'NULL' : 'now()'},dispatch_generation=dispatch_generation+1,
         available_at=now()+($5::double precision*interval '1 millisecond'),updated_at=now()
       WHERE id=$1 AND lease_token=$6 RETURNING *`,
      [run.id, state, failureCode, retryable || ambiguous, delay, input.token])
    await client.query("INSERT INTO transcription_events(run_id,chunk_id,event_type,detail) VALUES($1,$2,$3,$4)", [run.id, current.id, canRetry ? 'chunk_retry_scheduled' : 'chunk_failed', JSON.stringify({ code: failureCode, retryable })])
    if (canRetry && updated) await client.query(
      `INSERT INTO transcription_outbox(run_id,generation,available_at) VALUES($1,$2,now()+($3::double precision*interval '1 millisecond'))
       ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL`, [run.id, updated.dispatch_generation, delay])
    else await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [run.id])
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/** Facts recorded for one successful provider call; committed atomically with its segments. */
interface ChunkAccounting {
  durationMs: number; billedSeconds: number; actualMicros: bigint | null; correlationId: string; attemptNumber: number
  usageSource: 'provider_reported' | 'estimated'; detectedLanguage: string | null; providerId: string; modelId: string
}
interface FinalizedRun {
  state: 'completed' | 'completed_with_warnings' | 'failed'
  segments: number
  uncertain: boolean
  failedChunks: number
}

/**
 * Assembles the published transcript from every committed chunk.
 *
 * Chunks are transcribed independently, so their segments are stored as the provider reported them
 * and ownership is decided here, once, in a deterministic pass: a boundary phrase belongs to the one
 * chunk whose owned span contains its midpoint, so nothing is dropped and nothing is duplicated.
 * A chunk that permanently failed contributes nothing and the run reports a warning instead of
 * pretending the transcript is complete.
 */
async function finalizeRun(client: PoolClient, runId: string, versionId: string): Promise<FinalizedRun> {
  const { rows: chunks } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal', [runId])
  const { rows: rows } = await client.query<{ id: string; chunk_id: string; ordinal: number; start_us: string; end_us: string; text: string; speaker_label: string | null; uncertain_boundary: boolean; words: readonly unknown[] }>(
    'SELECT id,chunk_id,ordinal,start_us,end_us,text,speaker_label,uncertain_boundary,words FROM transcript_segments WHERE version_id=$1 AND chunk_id IS NOT NULL ORDER BY start_us,end_us,ordinal', [versionId])
  const byChunk = new Map<string, TranscriptSegment[]>()
  for (const row of rows) {
    const words = Array.isArray(row.words) ? row.words as { startUs: number; endUs: number; text: string }[] : []
    const list = byChunk.get(row.chunk_id) ?? []
    list.push({
      startUs: toNumber(row.start_us), endUs: toNumber(row.end_us), text: row.text,
      ...(row.speaker_label ? { speaker: row.speaker_label } : {}),
      ...(words.length > 0 ? { words: words.map((word) => ({ startUs: word.startUs, endUs: word.endUs, text: word.text })) } : {}),
      uncertainBoundary: row.uncertain_boundary,
    })
    byChunk.set(row.chunk_id, list)
  }
  const spans: MergeChunk[] = chunks.map((chunk) => ({
    id: chunk.id, ordinal: chunk.ordinal,
    ownedStartUs: toNumber(chunk.source_start_us), ownedEndUs: toNumber(chunk.source_end_us),
    requestStartUs: toNumber(chunk.request_start_us), requestEndUs: toNumber(chunk.request_end_us),
  }))
  const merged = mergeChunkSegments({ chunks: spans, segmentsByChunk: byChunk, toleranceUs: 100_000 })
  const failedChunks = chunks.filter((chunk) => chunk.state === 'failed').length
  // Rewrite the provider version with the assembled order. Ordinals become the global reading order,
  // which keeps the unique (version, chunk, ordinal) index satisfied per chunk.
  await client.query('DELETE FROM transcript_segments WHERE version_id=$1 AND chunk_id IS NOT NULL', [versionId])
  for (const [ordinal, segment] of merged.segments.entries()) {
    const words = (segment.words ?? []).map((word) => ({ startUs: word.startUs, endUs: word.endUs, text: word.text, confidence: null, speakerLabel: null, provenance: 'provider' }))
    await client.query(
      `INSERT INTO transcript_segments(version_id,chunk_id,ordinal,start_us,end_us,text,speaker_label,provenance,revision,words,uncertain_boundary)
       VALUES($1,$2,$3,$4,$5,$6,$7,'provider',1,$8,$9)`,
      [versionId, segment.chunkId, ordinal, segment.startUs, segment.endUs, segment.text, segment.speaker ?? null, JSON.stringify(words), segment.uncertainBoundary])
  }
  await client.query('UPDATE transcript_versions SET segment_count=(SELECT count(*) FROM transcript_segments WHERE version_id=$1),word_count=(SELECT coalesce(sum(jsonb_array_length(words)),0) FROM transcript_segments WHERE version_id=$1),updated_at=now() WHERE id=$1', [versionId])
  const state = failedChunks > 0 || merged.uncertain ? 'completed_with_warnings' : 'completed'
  return { state, segments: merged.segments.length, uncertain: merged.uncertain, failedChunks }
}

/**
 * Commits one chunk's segments, its chunk state, its run progress and its usage/settlement atomically,
 * fence-guarded by the lease token. Re-running the same delivery replaces only that chunk's rows and
 * cannot double-record usage, so a duplicate delivery never bills twice. The last arriving chunk also
 * assembles the published transcript, so a run never reports completion before it is readable.
 */
async function commitChunk(input: ClaimedChunk, segments: TranscriptSegment[], result: NormalizedTranscription, accounting: ChunkAccounting): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [run] } = await client.query<RunRow>('SELECT * FROM transcription_runs WHERE id=$1 AND lease_token=$2 FOR UPDATE', [input.run.id, input.token])
    if (!run) { await client.query('ROLLBACK'); return }
    const { rows: [current] } = await client.query<ChunkRow>('SELECT * FROM transcription_chunks WHERE id=$1 AND lease_token=$2 FOR UPDATE', [input.chunk.id, input.token])
    if (!current) { await client.query('ROLLBACK'); return }
    // Version 1 is the immutable provider original; later chunks append into that same version.
    const { rows: [version] } = await client.query<{ id: string }>(
      `INSERT INTO transcript_versions(run_id,version,state,provenance,segment_count,word_count,language)
       VALUES($1,1,'published','provider',0,0,$2)
       ON CONFLICT(run_id,version) DO UPDATE SET updated_at=now() RETURNING id`, [input.run.id, languageCode(result.language) ?? input.run.requested_language])
    await client.query('DELETE FROM transcript_segments WHERE version_id=$1 AND chunk_id=$2', [version.id, current.id])
    for (const [ordinal, segment] of segments.entries()) {
      // Provider words are kept only when the provider gave real timestamps; confidence is never invented.
      const words = (segment.words ?? []).map((word) => ({ startUs: word.startUs, endUs: word.endUs, text: word.text, confidence: null, speakerLabel: null, provenance: 'provider' }))
      await client.query(
        `INSERT INTO transcript_segments(version_id,chunk_id,ordinal,start_us,end_us,text,speaker_label,provenance,revision,words,uncertain_boundary)
         VALUES($1,$2,$3,$4,$5,$6,$7,'provider',1,$8,$9)`,
        [version.id, current.id, ordinal, segment.startUs, segment.endUs, segment.text, segment.speaker ?? null, JSON.stringify(words), segment.uncertainBoundary])
    }
    await client.query('UPDATE transcript_versions SET segment_count=(SELECT count(*) FROM transcript_segments WHERE version_id=$1),word_count=(SELECT coalesce(sum(jsonb_array_length(words)),0) FROM transcript_segments WHERE version_id=$1),updated_at=now() WHERE id=$1', [version.id])
    await client.query(
      `UPDATE transcription_chunks SET state='completed',segment_count=$3,error_code=NULL,retryable=false,lease_token=NULL,lease_expires_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1 AND lease_token=$2`,
      [current.id, input.token, segments.length])
    const { rows: [counts] } = await client.query<{ total: number; complete: number; outstanding: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE state IN ('completed','skipped'))::int AS complete,
              count(*) FILTER (WHERE state IN ('pending','queued','running'))::int AS outstanding
         FROM transcription_chunks WHERE run_id=$1`, [input.run.id])
    const done = counts.total > 0 && counts.outstanding === 0
    const cancelled = run.cancel_requested_at !== null
    if (cancelled) await client.query("UPDATE transcription_chunks SET state='cancelled',completed_at=now() WHERE run_id=$1 AND state IN ('pending','queued')", [run.id])
    let progress = Math.floor(counts.complete * 100 / counts.total)
    let state: string = cancelled ? 'cancelled' : 'queued'
    let final: FinalizedRun | null = null
    if (done && !cancelled) {
      // `merging` requires a live lease, so the run keeps this attempt's token until it is terminal.
      state = 'merging'
      await client.query("UPDATE transcription_runs SET state='merging',progress=99,completed_chunk_count=$2,active_version_id=$3,current_chunk=NULL,detected_language=coalesce(detected_language,$4),updated_at=now() WHERE id=$1 AND lease_token=$5", [input.run.id, counts.complete, version.id, languageCode(result.language), input.token])
      await client.query("INSERT INTO transcription_events(run_id,event_type) VALUES($1,'merging_started')", [input.run.id])
      final = await finalizeRun(client, input.run.id, version.id)
      state = final.state
      progress = 100
      await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,$2,$3)", [input.run.id, final.state === 'failed' ? 'validation_failed' : 'merge_completed', JSON.stringify({ segments: final.segments, uncertain: final.uncertain, failedChunks: final.failedChunks })])
    }
    // Between chunks the run is queued without a lease; terminal states retain any observed usage.
    if (done || cancelled) {
      const failureCode = state === 'failed' ? 'TRANSCRIPT_VALIDATION_FAILED' : null
      await client.query(
        `UPDATE transcription_runs SET state=$2,progress=$3,completed_chunk_count=$4,active_version_id=$5,current_chunk=NULL,
           lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,detected_language=coalesce(detected_language,$6),
           failure_code=$8,failure_retryable=false,completed_at=now(),available_at=now(),dispatch_generation=dispatch_generation+1,updated_at=now()
         WHERE id=$1 AND lease_token=$7`,
        [input.run.id, state, progress, counts.complete, version.id, languageCode(result.language), input.token, failureCode])
    } else {
      await client.query(
        `UPDATE transcription_runs SET state=$2,progress=$3,completed_chunk_count=$4,active_version_id=$5,current_chunk=NULL,
           lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,
           detected_language=coalesce(detected_language,$6),available_at=now(),dispatch_generation=dispatch_generation+1,updated_at=now()
         WHERE id=$1 AND lease_token=$7`,
        [input.run.id, state, progress, counts.complete, version.id, languageCode(result.language), input.token])
    }
    await client.query("INSERT INTO transcription_events(run_id,chunk_id,event_type,detail) VALUES($1,$2,'chunk_completed',$3)", [input.run.id, current.id, JSON.stringify({ segments: segments.length })])
    if (done && final) {
      await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,$2,$3)", [input.run.id, final.state === 'completed' ? 'completed' : final.state === 'completed_with_warnings' ? 'completed_with_warnings' : 'failed', JSON.stringify({ segments: final.segments })])
    }
    // Remaining work keeps its durable dispatch intent; a finished run clears it.
    if (!done && !cancelled) {
      await client.query(
        `INSERT INTO transcription_outbox(run_id,generation) VALUES($1,(SELECT dispatch_generation FROM transcription_runs WHERE id=$1))
         ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=now(),published_at=NULL`, [input.run.id])
    } else {
      await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [input.run.id])
    }
    // Usage and settlement live in this same fenced transaction: a stale delivery cannot bill twice.
    await recordTranscriptionUsage(client, {
      ownerId: input.run.owner_id, runId: input.run.id, chunkId: current.id, providerId: accounting.providerId, modelId: accounting.modelId,
      audioSeconds: accounting.billedSeconds, usageSource: accounting.usageSource, outcome: 'completed', costMicros: accounting.actualMicros,
      durationMs: accounting.durationMs, correlationId: accounting.correlationId, attemptNumber: accounting.attemptNumber,
      requestedLanguage: input.run.requested_language, detectedLanguage: accounting.detectedLanguage, errorCode: null,
    })
    await settleTranscriptionBudget(client, input.run.id, current.id, accounting.actualMicros, 'settled')
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/**
 * Single durable run/chunk processing entry point; also directly callable from tests.
 *
 * Cost discipline for exactly one provider call:
 *  1. reserve the estimated price of this chunk's audio before any byte leaves the server;
 *  2. send the chunk only if the reservation was granted;
 *  3. settle with the provider-reported duration when available, and record the usage row too.
 * A failed request that provably never reached the provider releases its reservation; an ambiguous
 * outcome keeps it spent, because a call that may have been billed must not look free.
 */
export async function processTranscriptionRun(payload: TranscriptionQueuePayload, dependencies: TranscriptionProcessDependencies = {}): Promise<void> {
  const config = dependencies.config ?? getTranscriptionConfig()
  const input = await claim(payload, config)
  if (!input) return
  const controller = new AbortController()
  const signal = dependencies.signal ? AbortSignal.any([dependencies.signal, controller.signal]) : controller.signal
  let renewal: Promise<void> | undefined
  const renew = () => {
    if (renewal) return renewal
    renewal = (async () => {
      const { rows: [run] } = await pool.query<{ cancel_requested_at: Date | null }>(
        "UPDATE transcription_runs SET lease_expires_at=now()+($3::double precision*interval '1 millisecond'),heartbeat_at=now() WHERE id=$1 AND lease_token=$2 RETURNING cancel_requested_at", [input.run.id, input.token, config.leaseMs])
      if (!run || run.cancel_requested_at) controller.abort()
      if (run) await pool.query("UPDATE transcription_chunks SET lease_expires_at=now()+($3::double precision*interval '1 millisecond'),heartbeat_at=now() WHERE id=$1 AND lease_token=$2", [input.chunk.id, input.token, config.leaseMs])
    })().catch(() => { controller.abort() }).finally(() => { renewal = undefined })
    return renewal
  }
  const heartbeat = setInterval(() => { void renew() }, config.heartbeatMs)
  heartbeat.unref()
  const chunkSeconds = (toNumber(input.chunk.request_end_us) - toNumber(input.chunk.request_start_us)) / 1_000_000
  const estimatedMicros = transcriptionCostMicros({ audio_cost_per_minute: input.provider.audioCostPerMinute, pricing_currency: input.provider.pricingCurrency }, chunkSeconds)
  const correlationId = randomUUID()
  const attemptNumber = input.chunk.attempt_count
  let reserved = false
  let sent = false
  try {
    if (getAiConfig().killSwitch) throw new TranscriptionAdapterError('AI_CAPABILITY_UNSUPPORTED', false)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await reserveTranscriptionBudget(client, input.run.owner_id, input.run.id, input.chunk.id, attemptNumber, estimatedMicros)
      await client.query('COMMIT')
      reserved = true
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
    // Provider ceilings are enforced here as well as at planning time: a model could have been
    // reconfigured between admission and execution, and an oversized upload must never be sent.
    if (input.provider.maxAudioSeconds !== null && chunkSeconds > input.provider.maxAudioSeconds) throw new TranscriptionAdapterError('AI_REQUEST_INVALID', false)
    const slice = await readBytes(input, dependencies, signal)
    const adapter = createTranscriptionAdapter(input.provider.provider)
    await renew()
    if (signal.aborted) throw new TranscriptionAdapterError('AI_CANCELLED', false)
    const marked = await pool.query("UPDATE transcription_runs SET state='transcribing' WHERE id=$1 AND lease_token=$2 AND cancel_requested_at IS NULL RETURNING id", [input.run.id, input.token])
    if (!marked.rowCount) throw new TranscriptionAdapterError('AI_CANCELLED', false)
    const started = Date.now()
    sent = true
    const result = await adapter.transcribe(
      { audio: slice.wav, filename: `chunk-${String(input.chunk.ordinal).padStart(6, '0')}.wav`, mimeType: 'audio/wav', ...(input.run.requested_language ? { language: input.run.requested_language } : {}), granularities: input.provider.provider.capabilities?.wordTimestamps ? ['segment', 'word'] : ['segment'] },
      { signal, maxRequestMs: config.requestTimeoutMs, maxResponseBytes: config.maxResponseBytes, correlationId })
    const durationMs = Date.now() - started
    // Provider-reported billable duration wins when present; the sliced span is the honest fallback.
    const billedSeconds = result.usage.source === 'provider_reported' && result.usage.audioSeconds !== null
      ? result.usage.audioSeconds : (slice.endUs - slice.startUs) / 1_000_000
    const actualMicros = transcriptionCostMicros({ audio_cost_per_minute: input.provider.audioCostPerMinute, pricing_currency: input.provider.pricingCurrency }, billedSeconds)
    // Segments are stored exactly as the provider reported them, bounded by the slice that was sent.
    // Ownership across chunk boundaries is decided once, by the merge pass, not here.
    const segments = mapSegments(result, input.chunk, slice.startUs, slice.endUs)
    await commitChunk(input, segments, result, {
      durationMs, billedSeconds, actualMicros, correlationId, attemptNumber,
      usageSource: result.usage.source === 'provider_reported' ? 'provider_reported' : 'estimated',
      detectedLanguage: languageCode(result.language), providerId: input.provider.providerId, modelId: input.provider.modelId,
    })
  } catch (error) {
    const adapterError = error instanceof TranscriptionAdapterError ? error : null
    // Only a provably pre-network failure releases its reservation. A timeout, a 5xx or a dropped
    // connection may already have been processed and billed upstream, so that attempt stays spent.
    const neverSent = !sent || adapterError?.code === 'AI_REQUEST_INVALID' || adapterError?.code === 'AI_DESTINATION_BLOCKED' || adapterError?.code === 'AI_CAPABILITY_UNSUPPORTED'
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      if (reserved) {
        await settleTranscriptionBudget(client, input.run.id, input.chunk.id, null, neverSent ? 'released' : 'unknown')
        if (!neverSent) await recordTranscriptionUsage(client, {
          ownerId: input.run.owner_id, runId: input.run.id, chunkId: input.chunk.id, providerId: input.provider.providerId, modelId: input.provider.modelId,
          audioSeconds: 0, usageSource: 'unavailable', outcome: 'ambiguous',
          costMicros: estimatedMicros, durationMs: 0, correlationId, attemptNumber, requestedLanguage: input.run.requested_language, detectedLanguage: null, errorCode: adapterError?.code ?? 'TRANSCRIPT_WORKER_ERROR',
        })
      }
      await client.query('COMMIT')
    } catch (accountingError) { await client.query('ROLLBACK'); throw accountingError } finally { client.release() }
    await failClaim(input, error, sent && !neverSent)
  } finally {
    clearInterval(heartbeat)
    await renewal
  }
}

/** Starts one isolated BullMQ consumer; callers own its lifecycle and may nest it beside media work. */
export async function startTranscriptionWorker(config: TranscriptionConfig = getTranscriptionConfig()): Promise<TranscriptionRuntime> {
  const queue = createTranscriptionQueue(config)
  await queue.setGlobalConcurrency(config.concurrency)
  const shutdown = new AbortController()
  const worker = new Worker<TranscriptionQueuePayload>(
    TRANSCRIPTION_QUEUE_NAME,
    async (job) => processTranscriptionRun(job.data, { config, signal: shutdown.signal }),
    { connection: transcriptionRedisConnection(config), prefix: config.prefix, concurrency: config.concurrency, lockDuration: config.leaseMs, stalledInterval: config.leaseMs, maxStalledCount: 1 })
  worker.on('error', () => {})
  await worker.waitUntilReady()
  let closing = false
  let reconciling: Promise<number> | undefined
  const closed = Promise.withResolvers<void>()
  const reconcile = async () => {
    if (closing) return 0
    if (reconciling) return reconciling
    reconciling = dispatchTranscriptionOutbox(queue, config).finally(() => { reconciling = undefined })
    return reconciling
  }
  await reconcile()
  const timer = setInterval(() => { void reconcile().catch(() => undefined) }, config.reconcileMs)
  timer.unref()
  const close = async () => {
    if (closing) return closed.promise
    closing = true
    clearInterval(timer)
    shutdown.abort()
    await worker.close()
    await reconciling?.catch(() => undefined)
    await queue.close()
    closed.resolve()
  }
  return { reconcile, close, closed: closed.promise }
}

/**
 * Reconciliation only, for a process that already owns a BullMQ runtime and must not add a second
 * consumer. Recovers expired leases and republishes durable work; it never processes a run itself.
 */
export async function reconcileTranscriptions(queue?: Queue<TranscriptionQueuePayload>, config: TranscriptionConfig = getTranscriptionConfig()): Promise<number> {
  const owned = queue ?? createTranscriptionQueue(config)
  try { return await dispatchTranscriptionOutbox(owned, config) } finally { if (!queue) await owned.close() }
}
