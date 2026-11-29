import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  TRANSCRIPTION_RUN_STATES, TRANSCRIPTION_CHUNK_STATES, transcriptSegmentDtoSchema, transcriptVersionDtoSchema,
  transcriptionRunTerminal, assertTranscriptionRunTransition, transcriptionRunStateSchema,
} from '../../shared/transcription.js'
import {
  chunkDto, runDto, segmentDto, versionDto, transcriptionCreateSchema, transcriptionListQuerySchema,
  transcriptSegmentQuerySchema, transcriptSegmentEditRequestSchema, transcriptExportQuerySchema,
  TranscriptionError, type RunRow, type ChunkRow, type SegmentRow, type VersionRow,
} from '../../server/transcription/service.js'
import { getTranscriptionConfig, TRANSCRIPTION_QUEUE_NAME } from '../../server/transcription/queue.js'
import { planAudioChunks } from '../../server/transcription/chunking.js'

/**
 * Contract tests for the transcription API/worker boundary. These are deliberately DB-free: they
 * exercise the request schemas, the persisted-row -> wire-DTO mapping (including the bigint-as-text
 * columns PostgreSQL actually returns) and the queue configuration contract. The integration suite
 * owns live-database behaviour.
 */

const run = (overrides: Partial<RunRow> = {}): RunRow => ({
  id: randomUUID(), owner_id: randomUUID(), project_id: randomUUID(), source_asset_id: randomUUID(),
  manifest_run_id: randomUUID(), audio_artifact_id: randomUUID(), selected_audio_stream_index: 1,
  source_start_us: '0', source_duration_us: '9000000', requested_language: 'en', detected_language: null,
  contract_version: 1, output_schema_version: 1, state: 'queued', progress: 0, chunk_count: 2, completed_chunk_count: 0,
  current_chunk: null, idempotency_key: randomUUID(), execution_key: 'a'.repeat(64), dispatch_generation: 1,
  available_at: new Date(), queue_job_id: null, lease_token: null, lease_expires_at: null, heartbeat_at: null,
  cancel_requested_at: null, failure_code: null, failure_retryable: false, attempt_count: 0, max_attempts: 3,
  active_version_id: null, provider_id: randomUUID(), provider_name: 'Mock STT', model_id: 'mock-stt-1',
  manifest: { version: 2 }, manifest_checksum: 'b'.repeat(64),
  created_at: new Date('2026-01-01T00:00:00Z'), started_at: null, completed_at: null, ...overrides,
})
const chunk = (overrides: Partial<ChunkRow> = {}): ChunkRow => ({
  id: randomUUID(), run_id: randomUUID(), ordinal: 0, source_start_us: '0', source_end_us: '4500000',
  request_start_us: '0', request_end_us: '4500000', checksum: 'c'.repeat(64), state: 'pending',
  attempt_count: 0, max_attempts: 3, segment_count: 0, error_code: null, retryable: false,
  lease_token: null, lease_expires_at: null, created_at: new Date(), completed_at: null, ...overrides,
})
const segment = (overrides: Partial<SegmentRow> = {}): SegmentRow => ({
  id: randomUUID(), version_id: randomUUID(), chunk_id: randomUUID(), ordinal: 0, start_us: '0', end_us: '1500000',
  text: 'Synthetic test line', confidence: '0.90000', speaker_label: 'SPEAKER_1', provenance: 'provider',
  revision: 1, words: [], uncertain_boundary: false, created_at: new Date(), updated_at: new Date('2026-01-01T00:00:05Z'), ...overrides,
})
const version = (overrides: Partial<VersionRow> = {}): VersionRow => ({
  id: randomUUID(), run_id: randomUUID(), version: 1, state: 'published', provenance: 'provider',
  segment_count: 3, word_count: 0, language: 'en', checksum: null, created_by: null,
  restored_from_version_id: null, created_at: new Date('2026-01-01T00:00:00Z'), ...overrides,
})

describe('transcription request contract', () => {
  it('accepts a consented pipeline run, an optional canonical language and the shown provider', () => {
    const id = randomUUID(), provider = randomUUID()
    expect(transcriptionCreateSchema.parse({ pipelineRunId: id, consent: true })).toEqual({ pipelineRunId: id, language: null, consent: true, expectedProviderId: null })
    expect(transcriptionCreateSchema.parse({ pipelineRunId: id.toUpperCase(), language: 'EN', consent: true, expectedProviderId: provider.toUpperCase() })).toEqual({ pipelineRunId: id, language: 'en', consent: true, expectedProviderId: provider })
    // Without explicit consent no request may be admitted at all.
    expect(transcriptionCreateSchema.safeParse({ pipelineRunId: id }).success).toBe(false)
    expect(transcriptionCreateSchema.safeParse({ pipelineRunId: id, consent: false }).success).toBe(false)
    // Source facts are server-derived: a client cannot assert the asset, artifact, stream or duration.
    for (const body of [
      { pipelineRunId: id, consent: true, sourceAssetId: randomUUID() },
      { pipelineRunId: id, consent: true, audioArtifactId: randomUUID() },
      { pipelineRunId: id, consent: true, sourceDurationUs: 1 },
      { pipelineRunId: id, consent: true, selectedAudioStreamIndex: 0 },
      { pipelineRunId: 'not-a-uuid', consent: true },
      { pipelineRunId: id, consent: true, language: 'english' },
      { pipelineRunId: id, consent: true, language: 'e' },
    ]) expect(transcriptionCreateSchema.safeParse(body).success).toBe(false)
  })

  it('bounds list, segment and export queries', () => {
    expect(transcriptionListQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20, state: 'all' })
    expect(transcriptionListQuerySchema.safeParse({ pageSize: 51 }).success).toBe(false)
    expect(transcriptionListQuerySchema.safeParse({ state: 'cancelled' }).success).toBe(false)
    expect(transcriptSegmentQuerySchema.parse({})).toEqual({ page: 1, pageSize: 50 })
    expect(transcriptSegmentQuerySchema.safeParse({ pageSize: 201 }).success).toBe(false)
    expect(transcriptExportQuerySchema.safeParse({ format: 'ass' }).success).toBe(false)
    expect(transcriptExportQuerySchema.parse({ format: 'srt' })).toEqual({ format: 'srt' })
  })

  it('requires a real edit and rejects an empty or unknown one', () => {
    expect(transcriptSegmentEditRequestSchema.safeParse({}).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.safeParse({ expectedRevision: 2 }).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.safeParse({ text: '   ' }).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.safeParse({ startUs: -1 }).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.safeParse({ endUs: 1.5 }).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.safeParse({ segmentId: randomUUID(), text: 'ok' }).success).toBe(false)
    expect(transcriptSegmentEditRequestSchema.parse({ text: ' Edited line ', expectedRevision: 2 })).toEqual({ text: 'Edited line', expectedRevision: 2 })
  })
})

describe('transcription state contract', () => {
  it('exposes the durable state vocabulary from the shared contract', () => {
    expect([...TRANSCRIPTION_RUN_STATES]).toEqual(['queued', 'preparing_audio', 'transcribing', 'merging', 'validating', 'completed', 'completed_with_warnings', 'failed', 'cancelling', 'cancelled', 'outcome_unknown'])
    expect([...TRANSCRIPTION_CHUNK_STATES]).toEqual(['pending', 'queued', 'running', 'completed', 'failed', 'cancelled', 'skipped'])
    expect(transcriptionRunStateSchema.safeParse('outcome_unknown').success).toBe(true)
    for (const state of ['completed', 'completed_with_warnings', 'failed', 'cancelled', 'outcome_unknown'] as const) expect(transcriptionRunTerminal(state)).toBe(true)
    for (const state of ['queued', 'preparing_audio', 'transcribing', 'merging', 'validating', 'cancelling'] as const) expect(transcriptionRunTerminal(state)).toBe(false)
  })

  it('refuses an illegal transition and allows the documented ones', () => {
    expect(() => assertTranscriptionRunTransition('completed', 'transcribing')).toThrow()
    expect(() => assertTranscriptionRunTransition('queued', 'completed')).toThrow()
    expect(() => assertTranscriptionRunTransition('transcribing', 'merging')).not.toThrow()
    expect(() => assertTranscriptionRunTransition('failed', 'queued')).not.toThrow()
  })
})

describe('wire DTO mapping', () => {
  it('maps a run row to the wire view with numeric microseconds text columns', () => {
    const dto = runDto(run({ state: 'transcribing', progress: 50, completed_chunk_count: 1, current_chunk: 2, failure_code: 'AI_TIMEOUT', failure_retryable: true }), [chunk({ state: 'running', ordinal: 1 })])
    expect(dto).toMatchObject({
      state: 'transcribing', progress: 50, chunkCount: 2, completedChunks: 1, failedChunks: 0, currentChunk: 2,
      language: 'en', provider: 'Mock STT', model: 'mock-stt-1', failure: { code: 'AI_TIMEOUT', retryable: true },
      selectedAudioStreamIndex: 1, contractVersion: 1, outputSchemaVersion: 1,
    })
    // The pipeline run reference is the manifest run; the client reads `manifestRunId`.
    expect(dto.manifestRunId).toEqual(expect.any(String))
    expect(dto.createdAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('reports a finished run as 100 percent and a queued run without a current chunk', () => {
    expect(runDto(run({ state: 'completed' }), [chunk({ state: 'completed' })]).progress).toBe(100)
    expect(runDto(run(), [chunk()]).currentChunk).toBeNull()
    expect(runDto(run(), [chunk({ state: 'failed' })]).failedChunks).toBe(1)
  })

  it('maps stored rows into shared segment and version schemas', () => {
    const parsedSegment = transcriptSegmentDtoSchema.parse(segmentDto(segment()))
    // `speaker_label` is the stored column; the wire field is `speaker`.
    expect(parsedSegment).toMatchObject({ speaker: 'SPEAKER_1', confidence: 0.9, provenance: 'provider', revision: 1, editedAt: '2026-01-01T00:00:05.000Z' })
    expect(transcriptVersionDtoSchema.parse(versionDto(version({ version: 2, provenance: 'manual', segment_count: 4 })))).toMatchObject({ version: 2, provenance: 'manual', segmentCount: 4, language: 'en' })
    expect(chunkDto(chunk({ state: 'failed', error_code: 'AI_TIMEOUT', retryable: true }))).toMatchObject({ state: 'failed', sourceEndUs: 4_500_000, error: { code: 'AI_TIMEOUT', retryable: true } })
  })

  it('keeps a null confidence and null speaker null rather than inventing values', () => {
    expect(transcriptSegmentDtoSchema.parse(segmentDto(segment({ confidence: null, speaker_label: null })))).toMatchObject({ confidence: null, speaker: null })
  })
})

describe('provider-limit planning', () => {
  it('splits a long source so no request exceeds the model byte or duration ceiling', () => {
    const maxBytes = 25 * 1024 * 1024, maxDurationUs = 600 * 1_000_000
    const chunks = planAudioChunks({ sourceDurationUs: 3_600 * 1_000_000, sourceSizeBytes: 3_600 * 1_000_000 * 16_000 / 1_000_000, provider: { maxBytes, maxDurationUs, supportedFormats: [] } })
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.requestEndUs - chunk.requestStartUs).toBeLessThanOrEqual(maxDurationUs)
      expect(chunk.estimatedBytes).toBeLessThanOrEqual(maxBytes)
      expect(chunk.requestStartUs).toBeLessThanOrEqual(chunk.sourceStartUs)
      expect(chunk.requestEndUs).toBeGreaterThanOrEqual(chunk.sourceEndUs)
    }
    // Owned spans are a gapless partition of the source timeline.
    expect(chunks[0].sourceStartUs).toBe(0)
    expect(chunks.at(-1)!.sourceEndUs).toBe(3_600 * 1_000_000)
    for (let index = 1; index < chunks.length; index += 1) expect(chunks[index].sourceStartUs).toBe(chunks[index - 1].sourceEndUs)
    expect(new Set(chunks.map((chunk) => chunk.ordinal)).size).toBe(chunks.length)
  })

  it('is deterministic for identical input and rejects an unsupported audio format', () => {
    const input = { sourceDurationUs: 900 * 1_000_000, sourceSizeBytes: 4_000_000, checksumSeed: 'seed', provider: { maxBytes: null, maxDurationUs: null, supportedFormats: ['audio/wav'] } }
    expect(planAudioChunks(input)).toEqual(planAudioChunks(input))
    expect(() => planAudioChunks({ ...input, audioFormat: { mimeType: 'audio/mpeg' } })).toThrow()
  })
})

describe('queue configuration', () => {
  it('uses an isolated queue name and rejects a non-loopback Redis', () => {
    expect(TRANSCRIPTION_QUEUE_NAME).toBe('transcription-audio')
    const config = getTranscriptionConfig({ TRANSCRIPTION_QUEUE_PREFIX: 'capdub-phase4b-test', TRANSCRIPTION_REDIS_URL: 'redis://127.0.0.1:6386' })
    expect(config.concurrency).toBe(1)
    expect(config.maxAttempts).toBe(3)
    expect(config.leaseMs).toBeGreaterThanOrEqual(config.heartbeatMs * 3)
    expect(() => getTranscriptionConfig({ TRANSCRIPTION_REDIS_URL: 'redis://example.com:6379' })).toThrow()
    expect(() => getTranscriptionConfig({ TRANSCRIPTION_QUEUE_PREFIX: 'bad prefix!' })).toThrow()
    expect(() => getTranscriptionConfig({ TRANSCRIPTION_HEARTBEAT_MS: '5000', TRANSCRIPTION_LEASE_MS: '6000' })).toThrow()
  })

  it('surfaces a typed HTTP error instead of a bare message', () => {
    const error = new TranscriptionError(404, 'TRANSCRIPT_NOT_FOUND')
    expect(error.status).toBe(404)
    expect(error.code).toBe('TRANSCRIPT_NOT_FOUND')
  })
})
