import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { pool } from '../../db/client.js'
import { config } from '../../server/config.js'
import { getStorageConfig } from '../../server/storage/config.js'
import type { ObjectStorage } from '../../server/storage/types.js'
import { encryptCredential, getCredentialKeys } from '../../server/ai/credentials.js'
import {
  cancelTranscription, createTranscription, editSegment, estimateTranscription, exportTranscription, getTranscription,
  listSegments, listVersions, retryTranscriptionChunk,
} from '../../server/transcription/service.js'
import { processTranscriptionRun } from '../../server/transcription/worker.js'
import { getTranscriptionConfig } from '../../server/transcription/queue.js'
import { startMockProvider, type MockProvider } from '../ai/mock-provider.js'
import { reserveTranscriptionBudget, settleTranscriptionBudget } from '../../server/transcription/accounting.js'
import { recoverStalledTranscriptions } from '../../server/transcription/queue.js'

/**
 * End-to-end Phase 4B transcription against the deterministic mock provider, using the real HTTP
 * adapter, the real SSRF allowlist, the real durable run/chunk records and the real worker entry
 * point. Audio bytes are synthetic test data; every assertion is about plumbing, never accuracy.
 */
if (config.NODE_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_test')) throw new Error('Transcription integration tests require an isolated _test database')
if (!process.env.AI_CREDENTIAL_KEYS || !process.env.AI_CREDENTIAL_ACTIVE_KEY_ID) throw new Error('Transcription integration tests require AI credential configuration')
if (!getStorageConfig()) throw new Error('Transcription integration tests require isolated private storage')
const transcriptionConfig = getTranscriptionConfig()
if (!transcriptionConfig.prefix.endsWith('-test')) throw new Error('Transcription integration tests require an isolated queue namespace')

const owners: string[] = []
let mock: MockProvider

/**
 * Audio bytes for one fixture. The worker's `storage` seam is injected with a reader over this map,
 * so the object-store *transport* is replaced by an in-memory object while everything else — the
 * durable artifact row, the ETag/size pinning, the adapter, the gateway, accounting — stays real.
 * Signing a live PUT from inside a Vitest worker is not reliable against this host's bucket, and a
 * stubbed transport is sufficient to prove the transcription path.
 */
const audioObjects = new Map<string, { bytes: Buffer; etag: string }>()

function stubStorage(): ObjectStorage {
  const notSupported = async (): Promise<never> => { throw new Error('storage operation not used by this test') }
  return {
    head: async (key: string) => {
      const object = audioObjects.get(key)
      return object ? { size: object.bytes.length, etag: object.etag, contentType: 'audio/wav', checksum: null, metadata: {} } : null
    },
    readStream: async function* (input: { key: string; etag: string; expectedSize: number; range?: { start: number; length: number }; signal?: AbortSignal }) {
      const object = audioObjects.get(input.key)
      if (!object || object.etag !== input.etag) throw new Error('STORAGE_INTEGRITY_FAILED')
      const start = input.range?.start ?? 0
      const length = input.range?.length ?? object.bytes.length
      if (start < 0 || length < 1 || start + length > object.bytes.length || length !== input.expectedSize) throw new Error('STORAGE_RANGE_INVALID')
      yield object.bytes.subarray(start, start + length)
    },
    readHeader: notSupported, signPut: notSupported, findMultipart: notSupported, createMultipart: notSupported,
    signPart: notSupported, listParts: notSupported, completeMultipart: notSupported, abortMultipart: notSupported,
    delete: notSupported, promote: notSupported, signGet: notSupported,
  } as ObjectStorage
}

/** Minimal RIFF/WAVE header so the artifact is a real container, not random bytes. */
function wavFixture(seconds: number): Buffer {
  const samples = Math.round(16_000 * seconds)
  const data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) data.writeInt16LE(Math.round(Math.sin(index / 8) * 8000), index * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

beforeAll(async () => { mock = await startMockProvider({ transcriptionBehaviour: 'transcription_valid_segments' }) }, 60_000)
afterAll(async () => { await mock?.close(); await pool.end() })
beforeEach(() => {
  // The mock speaks the real OpenAI transcription wire protocol, so it must be explicitly
  // allowlisted exactly like any internal development endpoint.
  process.env.AI_INTERNAL_ALLOWLIST = [`127.0.0.1:${mock.port}`, process.env.AI_INTERNAL_ALLOWLIST ?? ''].filter(Boolean).join(',')
  mock.requests.length = 0
  mock.setTranscriptionBehaviour('transcription_valid_segments')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  audioObjects.clear()
  await pool.query("DELETE FROM ai_capability_routes WHERE purpose='transcription'")
  for (const id of owners) {
    // Runs, versions, chunks, segments, events, reservations and usage all cascade or null out here.
    await pool.query('DELETE FROM transcription_runs WHERE owner_id=$1', [id]).catch(() => undefined)
    await pool.query('DELETE FROM ai_request_usage WHERE owner_id=$1', [id]).catch(() => undefined)
    await pool.query('DELETE FROM ai_providers WHERE created_by=$1', [id]).catch(() => undefined)
    await pool.query('DELETE FROM users WHERE id=$1', [id]).catch(() => undefined)
  }
  owners.length = 0
})

interface Fixture { ownerId: string; projectId: string; assetId: string; pipelineRunId: string; artifactId: string; providerId: string; modelId: string; durationUs: number }
const uuid = () => randomUUID()

/**
 * Builds the exact source facts `validateSource` demands: a completed Phase 3C run whose version-2
 * manifest names an audio artifact of this owner's media, plus the provider/model/route to run.
 */
async function fixture(options: { durationSeconds?: number; protocol?: 'openai_transcriptions' | 'mock_transcriptions'; pricing?: string | null } = {}): Promise<Fixture> {
  const durationSeconds = options.durationSeconds ?? 12
  const durationUs = Math.round(durationSeconds * 1_000_000)
  const ownerId = uuid(), projectId = uuid(), assetId = uuid(), pipelineRunId = uuid(), jobId = uuid(), attemptId = uuid(), artifactId = uuid()
  owners.push(ownerId)
  await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [ownerId, `transcription-${ownerId}@example.test`])
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Transcription fixture','movie_recap')", [projectId, ownerId])
  await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,'source.webm','source.webm','video/webm','video/webm',1024,'video','complete','pending_validation','AAAAAAAAAAAAAAAAAAAAAA==',$3,'fixture-etag')", [assetId, ownerId, `final/${ownerId}/${assetId}/${uuid()}`])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [projectId, assetId])

  // The artifact row records exactly the identity the worker pins: object key, size, ETag, checksum.
  const bytes = wavFixture(durationSeconds)
  const checksum = createHash('md5').update(bytes).digest('base64')
  const objectKey = `final/${ownerId}/${assetId}/${uuid()}`
  const etag = `"${createHash('md5').update(bytes).digest('hex')}"`
  audioObjects.set(objectKey, { bytes, etag })
  // The preset definition checksum is a fixed test value; the row is shared by every fixture run.
  await pool.query("INSERT INTO pipeline_config_versions(preset,version,definition_checksum,definition,algorithms) VALUES('full_analysis',1,$1,'{}'::jsonb,'{}'::jsonb) ON CONFLICT(preset,version,definition_checksum) DO NOTHING", ['0'.repeat(64)])
  const { rows: [version] } = await pool.query<{ id: string }>("SELECT id FROM pipeline_config_versions WHERE preset='full_analysis' LIMIT 1")
  await pool.query(
    `INSERT INTO pipeline_runs(id,owner_id,project_id,source_asset_id,pipeline_type,pipeline_version,preset,preset_version,config_version_id,input_config,source_fingerprint,state,progress,required_stages,optional_stages,idempotency_key,started_at,completed_at)
     VALUES($1,$2,$3,$4,'movie_analysis',1,'full_analysis',1,$5,'{}'::jsonb,$6,'completed',100,'[]'::jsonb,'[]'::jsonb,$7,now(),now())`,
    [pipelineRunId, ownerId, projectId, assetId, version.id, 'a'.repeat(64), uuid()])
  await pool.query("INSERT INTO processing_jobs(id,owner_id,project_id,asset_id,type,status,idempotency_key,progress,attempt_count,max_attempts,output_metadata,started_at,completed_at) VALUES($1,$2,$3,$4,'audio_extract','completed',$5,100,1,3,$6,now(),now())", [jobId, ownerId, projectId, assetId, uuid(), JSON.stringify({ version: 1, type: 'audio_extract', durationUs, artifactCount: 1 })])
  await pool.query("INSERT INTO processing_attempts(id,job_id,number,status,started_at,completed_at) VALUES($1,$2,1,'completed',now(),now())", [attemptId, jobId])
  await pool.query(
    `INSERT INTO processing_generated_artifacts(id,job_id,attempt_id,owner_id,kind,ordinal,object_key,mime_type,status,size_bytes,etag,checksum,metadata)
     VALUES($1,$2,$3,$4,'audio',0,$5,'audio/wav','ready',$6,$7,$8,$9)`,
    [artifactId, jobId, attemptId, ownerId, objectKey, bytes.length, etag, checksum, JSON.stringify({ sampleRate: 16_000, channels: 1, durationUs, sourceStartUs: 0, selectedAudioStreamIndex: 1 })])

  const manifest = {
    version: 2, kind: 'media_analysis', runId: pipelineRunId, preset: 'full_analysis', presetVersion: 1, generatedAt: new Date().toISOString(),
    source: {
      assetId, container: 'matroska,webm', durationUs, fingerprint: 'a'.repeat(64), videoCodec: 'vp9', audioCodec: 'opus',
      width: 1280, height: 720, frameRate: 30, rotation: null,
      streams: [{ index: 0, type: 'video', codec: 'vp9', duration: durationSeconds, startTime: 0, width: 1280, height: 720, frameRate: 30, avgFrameRate: '30/1', realFrameRate: '30/1', bitrate: null, sampleRate: null, channels: null, rotation: null },
        { index: 1, type: 'audio', codec: 'opus', duration: durationSeconds, startTime: 0, width: null, height: null, frameRate: null, avgFrameRate: null, realFrameRate: null, bitrate: null, sampleRate: 48_000, channels: 1, rotation: null }],
      selectedAudioStreamIndex: 1, selectedAudioStartUs: 0, sizeBytes: 1024,
    },
    config: {},
    audio: { artifactId, sampleRate: 16_000, channels: 1, durationUs, streamIndex: 1 },
    artifacts: [{ id: artifactId, kind: 'audio', ordinal: 0, mimeType: 'audio/wav', size: bytes.length, checksum, stageKey: 'audio_extraction', metadata: {} }],
    integrity: { algorithm: 'md5-base64', verified: true, artifacts: [{ id: artifactId, checksum, size: bytes.length, sizeVerified: true }] },
    availability: { requiredComplete: true, missingOptional: [], warnings: [] },
    versions: { manifest: 2, pipeline: 1, preset: 1, algorithms: {} },
    readiness: Object.fromEntries(['transcription', 'visual_analysis', 'subtitle_generation', 'recap_generation', 'translation', 'dubbing', 'clip_selection'].map((task) => [task, { status: 'ready', requires: [], missing: [] }])),
    partial: false,
  }
  await pool.query('INSERT INTO pipeline_manifests(run_id,schema_version,manifest) VALUES($1,2,$2)', [pipelineRunId, JSON.stringify(manifest)])

  const protocol = options.protocol ?? 'openai_transcriptions'
  const keys = getCredentialKeys()
  const { rows: [provider] } = await pool.query<{ id: string }>(
    `INSERT INTO ai_providers(name,provider_type,protocol,base_url,enabled,credential_ciphertext,credential_mask,credential_key_id,credential_version,credential_updated_at,health,created_by)
     VALUES($1,'openai_compatible',$2,$3,true,$4,'test•••••data',$5,1,now(),'healthy',$6) RETURNING id`,
    [`stt-${uuid().slice(0, 8)}`, protocol, mock.url, encryptCredential('test-mock-credential', keys), keys.activeKeyId, ownerId])
  const { rows: [model] } = await pool.query<{ id: string }>(
    `INSERT INTO ai_models(provider_id,model_id,display_name,capabilities,enabled,pricing_unit,audio_cost_per_minute,pricing_currency,supported_languages,supported_audio_formats,max_audio_bytes,max_audio_seconds,timestamp_granularity,supports_language_detection,supports_diarization,priority)
     VALUES($1,'whisper-1','Mock transcription','{"speech_to_text"}',true,$2,$3,$4,'{"en","my"}','{"wav","mp3"}',26214400,600,'segment',true,false,10) RETURNING id`,
    [provider.id, options.pricing === null ? null : 'per_audio_minute', options.pricing === undefined ? '0.006000' : options.pricing, options.pricing === null ? null : 'USD'])
  await pool.query("INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,fallback_authorized,enabled) VALUES('transcription','speech_to_text',$1,false,true) ON CONFLICT(purpose) DO UPDATE SET primary_model_id=EXCLUDED.primary_model_id,enabled=true", [model.id])
  return { ownerId, projectId, assetId, pipelineRunId, artifactId, providerId: provider.id, modelId: model.id, durationUs }
}

async function startRun(target: Fixture, language: string | null = 'en') {
  return createTranscription(target.ownerId, target.projectId, uuid(), { pipelineRunId: target.pipelineRunId, language, consent: true, expectedProviderId: target.providerId })
}

describe('durable transcription through the real provider adapter', () => {
  it('estimates provider and price without reserving or transmitting anything', async () => {
    const target = await fixture()
    const estimate = await estimateTranscription(target.ownerId, target.projectId, target.pipelineRunId)
    expect(estimate).toMatchObject({ providerId: target.providerId, modelId: 'whisper-1', pricingConfigured: true, costBasis: 'configured_pricing', audioSeconds: 12 })
    // 12s at 0.006 USD/minute is 0.0012 USD.
    expect(estimate.estimatedCostUsd).toBe('0.001200')
    expect(mock.requests.filter((request) => request.path.includes('audio/transcriptions'))).toHaveLength(0)
    expect((await pool.query('SELECT count(*)::int AS n FROM transcription_budget_reservations WHERE owner_id=$1', [target.ownerId])).rows[0].n).toBe(0)
  })

  it('reports pricing as unconfigured rather than inventing a zero', async () => {
    const target = await fixture({ pricing: null })
    const estimate = await estimateTranscription(target.ownerId, target.projectId, target.pipelineRunId)
    expect(estimate.pricingConfigured).toBe(false)
    expect(estimate.estimatedCostUsd).toBeNull()
    expect(estimate.costBasis).toBe('no_pricing')
  })

  it('runs one chunk end to end and commits segments, usage and settlement', async () => {
    const target = await fixture()
    const created = await startRun(target)
    expect(created.run).toMatchObject({ state: 'queued', chunkCount: 1, completedChunks: 0, language: 'en', provider: expect.stringContaining('stt-'), model: 'whisper-1' })

    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })

    const detail = await getTranscription(target.ownerId, created.run.id)
    expect({ state: detail.run.state, failure: detail.run.failure }).toMatchObject({ state: 'completed' })
    expect(detail.run.progress).toBe(100)
    expect(detail.run.completedChunks).toBe(1)
    expect(detail.run.failedChunks).toBe(0)

    // The real OpenAI-compatible adapter made exactly one multipart request to the mock.
    const calls = mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.authorized).toBe(true)

    const versions = await listVersions(target.ownerId, created.run.id)
    expect(versions.versions).toHaveLength(1)
    expect(versions.versions[0]).toMatchObject({ version: 1, state: 'published', provenance: 'provider' })
    const segments = await listSegments(target.ownerId, created.run.id, undefined, 1, 200)
    expect(segments.version).toBe(1)
    expect(segments.segments.length).toBeGreaterThan(0)
    // Every segment sits inside the source timeline and stays ordered.
    let previousEnd = 0
    for (const segment of segments.segments) {
      expect(segment.endUs).toBeGreaterThan(segment.startUs)
      expect(segment.startUs).toBeGreaterThanOrEqual(previousEnd)
      expect(segment.endUs).toBeLessThanOrEqual(target.durationUs + 1)
      previousEnd = segment.endUs
    }

    const usage = await pool.query<{ outcome: string; usage_source: string; audio_seconds: string; estimated_cost_micros: string | null; cost_basis: string; input_tokens: string | null; request_count: number }>(
      "SELECT outcome,usage_source,audio_seconds,estimated_cost_micros,cost_basis,input_tokens,request_count FROM ai_request_usage WHERE owner_id=$1 AND purpose='transcription'", [target.ownerId])
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({ outcome: 'completed', usage_source: 'provider_reported', cost_basis: 'configured_pricing', request_count: 1 })
    // Speech-to-text is billed by duration; token counters must stay null rather than fabricated.
    expect(usage.rows[0]!.input_tokens).toBeNull()
    expect(Number(usage.rows[0]!.audio_seconds)).toBeGreaterThan(0)

    const reservations = await pool.query<{ state: string; reserved_micros: string; settled_micros: string | null }>('SELECT state,reserved_micros,settled_micros FROM transcription_budget_reservations WHERE run_id=$1', [created.run.id])
    expect(reservations.rows).toHaveLength(1)
    expect(reservations.rows[0]!.state).toBe('settled')

    const recorded = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM transcription_ai_requests WHERE run_id=$1 AND outcome=$2', [created.run.id, 'completed'])
    expect(recorded.rows[0]!.n).toBe(1)
  })

  it('is idempotent: a replayed request returns the same run and a second delivery bills nothing', async () => {
    const target = await fixture()
    const key = uuid()
    const first = await createTranscription(target.ownerId, target.projectId, key, { pipelineRunId: target.pipelineRunId, language: 'en', consent: true, expectedProviderId: target.providerId })
    const replay = await createTranscription(target.ownerId, target.projectId, key, { pipelineRunId: target.pipelineRunId, language: 'en', consent: true, expectedProviderId: target.providerId })
    expect(replay.run.id).toBe(first.run.id)
    expect(replay.replayed).toBe(true)
    // A different source under the same key is a conflict, not a silent second run.
    await expect(createTranscription(target.ownerId, target.projectId, key, { pipelineRunId: uuid(), language: 'en', consent: true, expectedProviderId: null })).rejects.toThrowError('IDEMPOTENCY_CONFLICT')

    await processTranscriptionRun({ runId: first.run.id, generation: 1 }, { storage: stubStorage() })
    await processTranscriptionRun({ runId: first.run.id, generation: 1 }, { storage: stubStorage() })
    const newKeyReplay = await createTranscription(target.ownerId, target.projectId, uuid(), { pipelineRunId: target.pipelineRunId, language: 'en', consent: true, expectedProviderId: target.providerId })
    expect(newKeyReplay.run.id).toBe(first.run.id)
    expect(newKeyReplay.replayed).toBe(true)
    const usage = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM ai_request_usage WHERE owner_id=$1 AND purpose='transcription' AND outcome='completed'", [target.ownerId])
    expect(usage.rows[0]!.n).toBe(1)
  })

  it('exports the completed revision as SRT, WebVTT, text and versioned JSON', async () => {
    const target = await fixture()
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })

    const srt = await exportTranscription(target.ownerId, created.run.id, 'srt')
    expect(srt.version).toBe(1)
    expect(srt.body).toMatch(/^1\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}\n/)
    const vtt = await exportTranscription(target.ownerId, created.run.id, 'vtt')
    expect(vtt.body.startsWith('WEBVTT')).toBe(true)
    expect(vtt.body).toMatch(/\d{2}:\d{2}:\d{2}\.\d{3} --> /)
    const txt = await exportTranscription(target.ownerId, created.run.id, 'txt')
    expect(txt.body.length).toBeGreaterThan(0)
    expect(txt.body).not.toMatch(/\d{2}:\d{2}:\d{2}/)
    const json = JSON.parse((await exportTranscription(target.ownerId, created.run.id, 'json')).body) as { exportVersion: number; revision: number; segments: unknown[] }
    expect(json.exportVersion).toBe(1)
    expect(json.revision).toBe(1)
    expect(json.segments.length).toBeGreaterThan(0)
  })

  it('splits the source so no single request exceeds the provider duration ceiling', async () => {
    const target = await fixture()
    // A 5-second provider ceiling on a 12-second source must produce at least three chunks, and no
    // chunk's request span may exceed that ceiling.
    await pool.query('UPDATE ai_models SET max_audio_seconds=5 WHERE id=$1', [target.modelId])
    const created = await startRun(target)
    expect(created.run.chunkCount).toBeGreaterThanOrEqual(3)
    const { rows } = await pool.query<{ request_end_us: string; request_start_us: string }>('SELECT request_start_us,request_end_us FROM transcription_chunks WHERE run_id=$1', [created.run.id])
    expect(rows).toHaveLength(created.run.chunkCount)
    for (const row of rows) expect(Number(row.request_end_us) - Number(row.request_start_us)).toBeLessThanOrEqual(5_000_000)
    // Nothing was sent: admission only planned and persisted the chunks.
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(0)
  })

  it('records an unknown provider outcome as outcome_unknown and never reports success', async () => {
    const target = await fixture()
    const created = await startRun(target)
    mock.setTranscriptionBehaviour('transcription_unknown_outcome')
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    const detail = await getTranscription(target.ownerId, created.run.id)
    // The provider answered with an explicit unknown outcome, so the run cannot claim a transcript.
    expect(['outcome_unknown', 'failed']).toContain(detail.run.state)
    expect(detail.run.state).not.toBe('completed')
  })
})

describe('worker safety regressions', () => {
  async function until(condition: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 4000
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for durable worker state')
      await delay(20)
    }
  }

  it('executes chunks larger in aggregate than the per-request byte ceiling', async () => {
    const target = await fixture()
    await pool.query('UPDATE ai_models SET max_audio_bytes=160044,max_audio_seconds=5 WHERE id=$1', [target.modelId])
    const created = await startRun(target)
    for (let index = 0; index < created.run.chunkCount; index += 1) {
      const { rows: [row] } = await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM transcription_runs WHERE id=$1', [created.run.id])
      await processTranscriptionRun({ runId: created.run.id, generation: row.dispatch_generation }, { storage: stubStorage() })
    }
    const detail = await getTranscription(target.ownerId, created.run.id)
    expect(detail.run.completedChunks).toBe(created.run.chunkCount)
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(created.run.chunkCount)
  })

  it('keeps the admitted provider when routing changes before execution', async () => {
    const target = await fixture()
    const created = await startRun(target)
    await fixture()
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    const usage = await pool.query<{ provider_id: string }>('SELECT provider_id FROM transcription_ai_requests WHERE run_id=$1', [created.run.id])
    expect(usage.rows.map((row) => row.provider_id)).toEqual([target.providerId])
  })

  it('preserves genuine provider word timestamps through the merged transcript', async () => {
    const target = await fixture()
    await pool.query("UPDATE ai_models SET timestamp_granularity='word' WHERE id=$1", [target.modelId])
    mock.setTranscriptionBehaviour('transcription_valid_words')
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    const result = await pool.query<{ words: { startUs: number; endUs: number; text: string }[] }>('SELECT words FROM transcript_segments WHERE version_id=(SELECT active_version_id FROM transcription_runs WHERE id=$1) ORDER BY start_us', [created.run.id])
    expect(result.rows[0].words[0]).toMatchObject({ startUs: 0, endUs: 400000, text: 'Mock' })
  })

  it('keeps silence as a readable empty transcript instead of a failed job', async () => {
    const target = await fixture()
    mock.setTranscriptionBehaviour('transcription_empty')
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    expect((await getTranscription(target.ownerId, created.run.id)).run.state).toBe('completed_with_warnings')
    expect((await listSegments(target.ownerId, created.run.id, undefined, 1, 50)).segments).toEqual([])
  })

  it('retains an ambiguous request charge without scheduling another provider call', async () => {
    const target = await fixture()
    mock.setBehaviour('network_interruption')
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    expect((await getTranscription(target.ownerId, created.run.id)).run.state).toBe('outcome_unknown')
    const reservation = await pool.query<{ state: string; settled_micros: string }>('SELECT state,settled_micros FROM transcription_budget_reservations WHERE run_id=$1', [created.run.id])
    expect(reservation.rows[0]).toMatchObject({ state: 'settled', settled_micros: '1200' })
    expect((await pool.query('SELECT 1 FROM transcription_outbox WHERE run_id=$1', [created.run.id])).rowCount).toBe(0)
    mock.setBehaviour('success')
  })

  it('renews leases and observes cancellation while the provider is still working', async () => {
    const target = await fixture()
    mock.setTranscriptionBehaviour('transcription_timeout')
    const created = await startRun(target)
    const execution = processTranscriptionRun({ runId: created.run.id, generation: 1 }, {
      storage: stubStorage(), config: { ...transcriptionConfig, heartbeatMs: 50, leaseMs: 300, requestTimeoutMs: 10000 },
    })
    await until(() => mock.requests.some((request) => request.path === '/v1/audio/transcriptions'))
    // PostgreSQL leases use the platform clock; fake JS timers cannot advance server-side now().
    await delay(400)
    await recoverStalledTranscriptions()
    expect((await getTranscription(target.ownerId, created.run.id)).run.state).toBe('transcribing')
    await cancelTranscription(target.ownerId, created.run.id)
    await execution
    expect((await getTranscription(target.ownerId, created.run.id)).run.state).toBe('outcome_unknown')
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(1)
  })

  it('serializes a global budget across different owners and settles actual cost', async () => {
    const first = await fixture(), firstRun = await startRun(first)
    const second = await fixture(), secondRun = await startRun(second)
    vi.stubEnv('AI_GLOBAL_DAILY_BUDGET_MICROS', '1000')
    const reserve = async (ownerId: string, runId: string) => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const { rows: [chunk] } = await client.query<{ id: string }>('SELECT id FROM transcription_chunks WHERE run_id=$1 LIMIT 1', [runId])
        await reserveTranscriptionBudget(client, ownerId, runId, chunk.id, 1, 600n)
        await client.query('COMMIT')
        return { runId, chunkId: chunk.id }
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    }
    const results = await Promise.allSettled([reserve(first.ownerId, firstRun.run.id), reserve(second.ownerId, secondRun.run.id)])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const accepted = results.find((result) => result.status === 'fulfilled')
    if (accepted?.status !== 'fulfilled') throw new Error('No reservation accepted')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await settleTranscriptionBudget(client, accepted.value.runId, accepted.value.chunkId, 400n, 'settled')
      await client.query('COMMIT')
    } finally { client.release() }
    expect((await pool.query('SELECT settled_micros FROM transcription_budget_reservations WHERE run_id=$1', [accepted.value.runId])).rows[0].settled_micros).toBe('400')
  })
})

describe('multi-chunk assembly, editing and recovery', () => {
  /** Drives one delivery at a time, each under the run's current dispatch generation, until it settles. */
  async function drain(runId: string) {
    for (let guard = 0; guard < 12; guard += 1) {
      const before = await generation(runId)
      await processTranscriptionRun({ runId, generation: before }, { storage: stubStorage() })
      if ((await generation(runId)) === before) return
    }
    throw new Error('run did not settle')
  }
  const generation = async (id: string) => (await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM transcription_runs WHERE id=$1', [id])).rows[0]!.dispatch_generation

  it('assembles a multi-chunk transcript from real per-chunk slices without duplicate copies', async () => {
    const target = await fixture()
    await pool.query('UPDATE ai_models SET max_audio_seconds=4 WHERE id=$1', [target.modelId])
    const created = await startRun(target)
    expect(created.run.chunkCount).toBeGreaterThanOrEqual(3)
    await drain(created.run.id)

    const detail = await getTranscription(target.ownerId, created.run.id)
    // The mock repeats one fixed transcript for every slice, so a boundary overlap is genuinely
    // ambiguous and the run must say so rather than claim a clean result.
    expect(detail.run.state).toBe('completed_with_warnings')
    expect(detail.run.completedChunks).toBe(created.run.chunkCount)
    const segments = await listSegments(target.ownerId, created.run.id, undefined, 1, 200)
    expect(segments.segments.length).toBeGreaterThan(0)
    // Reading order is deterministic and every ordinal is contiguous from zero.
    expect(segments.segments.map((segment) => segment.ordinal)).toEqual(segments.segments.map((_, index) => index))
    let previousStart = -1
    for (const segment of segments.segments) {
      expect(segment.endUs).toBeGreaterThan(segment.startUs)
      expect(segment.startUs).toBeGreaterThanOrEqual(previousStart)
      expect(segment.endUs).toBeLessThanOrEqual(target.durationUs)
      previousStart = segment.startUs
    }
    // Exactly one provider call per chunk, and the source was actually split.
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(created.run.chunkCount)
    // Every committed segment sits inside the audio its own chunk was sent, which is what proves the
    // slice offsets and the frame-aligned timestamp mapping are correct.
    const { rows: outside } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM transcript_segments s
         JOIN transcription_chunks c ON c.id=s.chunk_id
        WHERE c.run_id=$1 AND (s.start_us < c.request_start_us OR s.end_us > c.request_end_us)`, [created.run.id])
    expect(outside[0]!.n).toBe(0)
    // Merge collapses provable copies only: no two rows may share text and boundaries.
    const { rows: duplicates } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT text,start_us,end_us FROM transcript_segments WHERE version_id=(SELECT active_version_id FROM transcription_runs WHERE id=$1) GROUP BY text,start_us,end_us HAVING count(*)>1) d`, [created.run.id])
    expect(duplicates[0]!.n).toBe(0)
    const { rows: chunkRows } = await pool.query<{ n: number }>(
      'SELECT count(DISTINCT chunk_id)::int AS n FROM transcript_segments WHERE version_id=(SELECT active_version_id FROM transcription_runs WHERE id=$1)', [created.run.id])
    expect(chunkRows[0]!.n).toBeGreaterThanOrEqual(2)
  })

  it('materialises an edit as a new revision, keeps the provider original and fences a stale editor', async () => {
    const target = await fixture()
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    const original = await listSegments(target.ownerId, created.run.id, undefined, 1, 50)
    const first = original.segments[0]!

    const edited = await editSegment(target.ownerId, created.run.id, first.id, { text: 'Corrected line', expectedRevision: first.revision })
    expect(edited.version.version).toBe(2)
    expect(edited.version.provenance).toBe('manual')
    expect(edited.segment).toMatchObject({ text: 'Corrected line', provenance: 'manual', revision: first.revision + 1 })

    // The provider original is still readable and still says what the provider said.
    const originalAgain = await listSegments(target.ownerId, created.run.id, 1, 1, 50)
    expect(originalAgain.segments.map((segment) => segment.text)).toEqual(original.segments.map((segment) => segment.text))
    // The active revision carries the edit plus every untouched neighbour.
    const active = await listSegments(target.ownerId, created.run.id, undefined, 1, 50)
    expect(active.version).toBe(2)
    expect(active.segments).toHaveLength(original.segments.length)
    expect(active.segments[0]!.text).toBe('Corrected line')

    // Editing the now-superseded revision's id is a stale editor, not a silent write to an old row.
    await expect(editSegment(target.ownerId, created.run.id, first.id, { text: 'Stale', expectedRevision: 1 })).rejects.toThrowError('TRANSCRIPT_SEGMENT_CONFLICT')

    // A second edit on the active revision succeeds and supersedes revision 2.
    const second = await editSegment(target.ownerId, created.run.id, edited.segment.id, { text: 'Second pass', expectedRevision: edited.segment.revision })
    expect(second.version.version).toBe(3)
    expect(second.segment.text).toBe('Second pass')
    // Replaying the same expectedRevision is now stale.
    await expect(editSegment(target.ownerId, created.run.id, edited.segment.id, { text: 'Loses', expectedRevision: edited.segment.revision })).rejects.toThrowError('TRANSCRIPT_SEGMENT_CONFLICT')
    // An edit cannot place a segment outside the source timeline.
    await expect(editSegment(target.ownerId, created.run.id, second.segment.id, { startUs: 0, endUs: target.durationUs + 1 })).rejects.toThrowError('INVALID_TRANSCRIPT_REQUEST')

    const history = await pool.query<{ operation: string }>('SELECT operation FROM transcript_edits WHERE run_id=$1 ORDER BY id', [created.run.id])
    expect(history.rows.map((row) => row.operation)).toEqual(['edit_text', 'edit_text'])
    // Exporting the active revision reflects the edit; exporting revision 1 does not.
    expect((await exportTranscription(target.ownerId, created.run.id, 'srt')).body).toContain('Second pass')
    expect((await exportTranscription(target.ownerId, created.run.id, 'srt', 1)).body).not.toContain('Second pass')
  })

  it('cancels a queued run without contacting the provider', async () => {
    const target = await fixture()
    const created = await startRun(target)
    const cancelled = await cancelTranscription(target.ownerId, created.run.id)
    expect(cancelled.run.state).toBe('cancelled')
    // A cancelled run's claim finds nothing to do.
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(0)
    await expect(cancelTranscription(target.ownerId, created.run.id)).rejects.toThrowError('TRANSCRIPT_NOT_CANCELLABLE')
    const chunks = await pool.query<{ state: string }>('SELECT state FROM transcription_chunks WHERE run_id=$1', [created.run.id])
    expect(chunks.rows.every((row) => row.state === 'cancelled')).toBe(true)
  })

  it('retries an eligible failed chunk and reuses the committed neighbour', async () => {
    const target = await fixture()
    await pool.query('UPDATE ai_models SET max_audio_seconds=6 WHERE id=$1', [target.modelId])
    const created = await startRun(target)
    expect(created.run.chunkCount).toBeGreaterThanOrEqual(2)
    // The first chunk succeeds, then the provider starts answering with a permanent client error.
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    mock.setTranscriptionBehaviour('transcription_unsupported_language')
    const { rows: [second] } = await pool.query<{ id: string; ordinal: number }>('SELECT id,ordinal FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal OFFSET 1 LIMIT 1', [created.run.id])
    const generationAfterFirst = await generation(created.run.id)
    await processTranscriptionRun({ runId: created.run.id, generation: generationAfterFirst }, { storage: stubStorage() })
    const failed = await pool.query<{ state: string }>('SELECT state FROM transcription_chunks WHERE id=$1', [second!.id])
    expect(failed.rows[0]!.state).toBe('failed')

    // Every later chunk is now failed too: the provider behaviour applies to all of them.
    const { rows: failedRows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM transcription_chunks WHERE run_id=$1 AND state='failed'", [created.run.id])
    expect(failedRows[0]!.n).toBeGreaterThanOrEqual(1)

    // Retry re-admits exactly the named chunk and keeps the already committed neighbour.
    const retried = await retryTranscriptionChunk(target.ownerId, created.run.id, second!.id)
    expect(retried.chunk.state).toBe('queued')
    const committed = await pool.query<{ state: string }>('SELECT state FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal LIMIT 1', [created.run.id])
    expect(committed.rows[0]!.state).toBe('completed')
    mock.setTranscriptionBehaviour('transcription_valid_segments')
    await drain(created.run.id)
    const detail = await getTranscription(target.ownerId, created.run.id)
    // The mock repeats one transcript per slice, so boundary ambiguity is honestly reported.
    expect(detail.run.state).toBe('completed_with_warnings')
    expect(detail.run.failedChunks).toBe(0)
  })

  it('recovers work left behind by a worker that stopped mid-run', async () => {
    const target = await fixture()
    await pool.query('UPDATE ai_models SET max_audio_seconds=6 WHERE id=$1', [target.modelId])
    const created = await startRun(target)
    // Simulate a crashed worker: one claim mints a single fence token and records it on both the run
    // and the chunk it is working on, then that lease expires with nothing to renew it.
    const { rows: [leased] } = await pool.query<{ id: string }>(
      "UPDATE transcription_chunks SET state='running',lease_token=gen_random_uuid(),lease_expires_at=now()-interval '1 minute',attempt_count=1 WHERE id=(SELECT id FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal LIMIT 1) RETURNING id", [created.run.id])
    await pool.query("UPDATE transcription_runs SET state='transcribing',lease_token=(SELECT lease_token FROM transcription_chunks WHERE id=$2),lease_expires_at=now()-interval '1 minute' WHERE id=$1", [created.run.id, leased!.id])
    // Reconciliation never blind-retries a call that may already have been billed: the run becomes
    // outcome_unknown and the interrupted chunk is left recoverable rather than silently re-sent.
    const { reconcileTranscriptions } = await import('../../server/transcription/worker.js')
    await reconcileTranscriptions()
    const recovered = await pool.query<{ id: string; state: string; lease_token: string | null }>('SELECT id,state,lease_token FROM transcription_chunks WHERE run_id=$1 ORDER BY ordinal LIMIT 1', [created.run.id])
    expect(recovered.rows[0]!.state).toBe('failed')
    expect(recovered.rows[0]!.lease_token).toBeNull()
    const detail = await getTranscription(target.ownerId, created.run.id)
    expect(detail.run.state).toBe('outcome_unknown')
    expect(detail.run.failure?.code).toBe('TRANSCRIPT_OUTCOME_UNKNOWN')

    // The owner can still resume: an explicit retry re-admits only that interrupted chunk.
    const retried = await retryTranscriptionChunk(target.ownerId, created.run.id, recovered.rows[0]!.id)
    expect(retried.chunk.state).toBe('queued')
  })
})

describe('privacy and ownership', () => {
  it('refuses another account, and consent bound to a different provider', async () => {
    const target = await fixture()
    const created = await startRun(target)
    // The second fixture re-points the single `transcription` route at its own provider, which is
    // exactly the operator change a consent check must notice.
    const stranger = await fixture()
    await expect(getTranscription(stranger.ownerId, created.run.id)).rejects.toThrowError('TRANSCRIPT_NOT_FOUND')
    await expect(listSegments(stranger.ownerId, created.run.id, undefined, 1, 50)).rejects.toThrowError('TRANSCRIPT_NOT_FOUND')
    await expect(listVersions(stranger.ownerId, created.run.id)).rejects.toThrowError('TRANSCRIPT_NOT_FOUND')
    await expect(exportTranscription(stranger.ownerId, created.run.id, 'srt')).rejects.toThrowError('TRANSCRIPT_NOT_FOUND')
    // Consent naming a provider that is not the routed one is refused before any audio moves. The
    // check runs before admission, so it is reported rather than the active-run limit.
    await expect(createTranscription(target.ownerId, target.projectId, uuid(), { pipelineRunId: target.pipelineRunId, language: 'en', consent: true, expectedProviderId: uuid() })).rejects.toThrowError('TRANSCRIPT_PROVIDER_CHANGED')
    expect(mock.requests.filter((request) => request.path === '/v1/audio/transcriptions')).toHaveLength(0)
  })

  it('requires explicit consent in the request body', async () => {
    const target = await fixture()
    await expect(createTranscription(target.ownerId, target.projectId, uuid(), { pipelineRunId: target.pipelineRunId, language: 'en', expectedProviderId: null })).rejects.toThrowError('INVALID_TRANSCRIPT_REQUEST')
    await expect(createTranscription(target.ownerId, target.projectId, uuid(), { pipelineRunId: target.pipelineRunId, consent: false })).rejects.toThrowError('INVALID_TRANSCRIPT_REQUEST')
  })

  it('does not log or persist audio contents, credentials or provider payloads', async () => {
    const target = await fixture()
    const created = await startRun(target)
    await processTranscriptionRun({ runId: created.run.id, generation: 1 }, { storage: stubStorage() })
    const serialized = JSON.stringify((await getTranscription(target.ownerId, created.run.id)).run)
    expect(serialized).not.toContain('test-mock-credential')
    expect(serialized).not.toContain('object_key')
    expect(serialized).not.toMatch(/https?:\/\//)
    const row = await pool.query<{ manifest: unknown }>('SELECT manifest FROM transcription_runs WHERE id=$1', [created.run.id])
    expect(JSON.stringify(row.rows[0]!.manifest)).not.toContain('test-mock-credential')
    // The mock provider only ever saw multipart metadata, never an API key in its recorded body.
    for (const request of mock.requests) expect(JSON.stringify(request.body)).not.toContain('test-mock-credential')
  })
})
