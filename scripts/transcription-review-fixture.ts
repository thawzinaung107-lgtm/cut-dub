/**
 * Creates a NEW playable review project; existing projects and transcripts are retained.
 * Load the isolated preview API environment (including credentials), then run:
 * NODE_ENV=test MOCK_PROVIDER_URL=http://127.0.0.1:9010 npx tsx scripts/transcription-review-fixture.ts phase4b-review@example.test
 * Requires a loopback *_test database, loopback private *-test bucket and ffmpeg.
 * Open the printed URL while signed in as that account. This intentionally leaves
 * project 9f02c13b-f380-433e-a2f9-5eba442e300f unchanged for comparison.
 */
import { createHash, randomUUID } from 'node:crypto'
import { pool } from '../db/client.js'
import { encryptCredential, getCredentialKeys } from '../server/ai/credentials.js'
import { createTranscription, editSegment, listSegments } from '../server/transcription/service.js'
import { processTranscriptionRun } from '../server/transcription/worker.js'
import { getObjectStorage } from '../server/storage/index.js'
import { assertLocalTestStorage, getStorageConfig } from '../server/storage/config.js'
import { config } from '../server/config.js'
import { initialize, issueUploadUrl, completeUpload } from '../server/media/service.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const OWNER_EMAIL = process.argv[2]
if (!OWNER_EMAIL || !/^\w[\w.-]*@[\w.-]+$/.test(OWNER_EMAIL)) throw new Error('Supply an existing preview account email')
const database = new URL(config.DATABASE_URL)
if (config.NODE_ENV !== 'test' || !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) || !database.pathname.endsWith('_test')) throw new Error('Requires an isolated loopback *_test database and NODE_ENV=test')
const mock = new URL(process.env.MOCK_PROVIDER_URL ?? '')
if (!['127.0.0.1', 'localhost', '[::1]'].includes(mock.hostname) || !['http:', 'https:'].includes(mock.protocol) || mock.username || mock.password || mock.search || mock.hash) throw new Error('Requires an explicit loopback mock provider URL')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Requires private test storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()
if (!storage?.putGenerated) throw new Error('Requires generated-object upload support')
// Resolve credentials before any database or storage mutation.
const keys = getCredentialKeys()

function wav(seconds: number): Buffer {
  const samples = Math.round(16_000 * seconds)
  const data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(16_000, 24); h.writeUInt32LE(32_000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

const { rows: [user] } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [OWNER_EMAIL])
if (!user) throw new Error(`No preview user ${OWNER_EMAIL}`)
const ownerId = user.id
const projectId = randomUUID(), pipelineRunId = randomUUID(), jobId = randomUUID(), attemptId = randomUUID(), artifactId = randomUUID()
const seconds = 30, durationUs = seconds * 1_000_000
const directory = await mkdtemp(join(tmpdir(), 'capdub-transcript-review-'))
let video: Buffer
try {
  const path = join(directory, 'review.mp4')
  await promisify(execFile)('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-movflags', '+faststart', path], { timeout: 60000 })
  video = await readFile(path)
} finally { await rm(directory, { recursive: true, force: true }) }
await pool.query("INSERT INTO projects(id,owner_id,title,type,description) VALUES($1,$2,'Harbour Lights teaser','movie_recap','Controlled generated media for Phase 4B transcript review')", [projectId, ownerId])
const upload = await initialize(ownerId, projectId, randomUUID(), { fileName: 'harbour-lights.mp4', mimeType: 'video/mp4', size: video.length, checksum: createHash('md5').update(video).digest('base64') })
const signed = await issueUploadUrl(ownerId, upload.id, { checksum: createHash('md5').update(video).digest('base64') })
const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(video), redirect: 'error' })
await response.body?.cancel()
if (!response.ok) throw new Error(`Source upload failed: ${response.status}`)
await completeUpload(ownerId, upload.id)
const assetId = upload.assetId
const bytes = wav(seconds)
const checksum = createHash('md5').update(bytes).digest('base64')
const objectKey = `final/${ownerId}/${assetId}/${randomUUID()}`
const stored = await storage.putGenerated({ key: objectKey, source: (async function* () { yield bytes })(), size: bytes.length, mimeType: 'audio/wav', checksum })
const etag = stored.etag
const fingerprint = createHash('sha256').update(video).digest('hex')
await pool.query("INSERT INTO pipeline_config_versions(preset,version,definition_checksum,definition,algorithms) VALUES('full_analysis',1,$1,'{}'::jsonb,'{}'::jsonb) ON CONFLICT(preset,version,definition_checksum) DO NOTHING", ['0'.repeat(64)])
const { rows: [pv] } = await pool.query<{ id: string }>("SELECT id FROM pipeline_config_versions WHERE preset='full_analysis' LIMIT 1")
await pool.query(
  `INSERT INTO pipeline_runs(id,owner_id,project_id,source_asset_id,pipeline_type,pipeline_version,preset,preset_version,config_version_id,input_config,source_fingerprint,state,progress,required_stages,optional_stages,idempotency_key,started_at,completed_at)
   VALUES($1,$2,$3,$4,'movie_analysis',1,'full_analysis',1,$5,'{}'::jsonb,$6,'completed',100,'[]'::jsonb,'[]'::jsonb,$7,now(),now())`,
  [pipelineRunId, ownerId, projectId, assetId, pv.id, fingerprint, randomUUID()])
await pool.query("INSERT INTO processing_jobs(id,owner_id,project_id,asset_id,type,status,idempotency_key,progress,attempt_count,max_attempts,output_metadata,started_at,completed_at) VALUES($1,$2,$3,$4,'audio_extract','completed',$5,100,1,3,$6,now(),now())", [jobId, ownerId, projectId, assetId, randomUUID(), JSON.stringify({ version: 1, type: 'audio_extract', durationUs, artifactCount: 1 })])
await pool.query("INSERT INTO processing_attempts(id,job_id,number,status,started_at,completed_at) VALUES($1,$2,1,'completed',now(),now())", [attemptId, jobId])
await pool.query(
  `INSERT INTO processing_generated_artifacts(id,job_id,attempt_id,owner_id,kind,ordinal,object_key,mime_type,status,size_bytes,etag,checksum,metadata)
   VALUES($1,$2,$3,$4,'audio',0,$5,'audio/wav','ready',$6,$7,$8,$9)`,
  [artifactId, jobId, attemptId, ownerId, objectKey, bytes.length, etag, checksum, JSON.stringify({ sampleRate: 16_000, channels: 1, durationUs, sourceStartUs: 0, selectedAudioStreamIndex: 1 })])

const manifest = {
  version: 2, kind: 'media_analysis', runId: pipelineRunId, preset: 'full_analysis', presetVersion: 1, generatedAt: new Date().toISOString(),
  source: {
    assetId, container: 'mov,mp4', durationUs, fingerprint, videoCodec: 'h264', audioCodec: 'aac',
    width: 1280, height: 720, frameRate: 30, rotation: null,
    streams: [
      { index: 0, type: 'video', codec: 'h264', duration: seconds, startTime: 0, width: 1280, height: 720, frameRate: 30, avgFrameRate: '30/1', realFrameRate: '30/1', bitrate: 2000000, sampleRate: null, channels: null, rotation: null },
      { index: 1, type: 'audio', codec: 'aac', duration: seconds, startTime: 0, width: null, height: null, frameRate: null, avgFrameRate: null, realFrameRate: null, bitrate: 128000, sampleRate: 48_000, channels: 2, rotation: null },
    ],
    selectedAudioStreamIndex: 1, selectedAudioStartUs: 0, sizeBytes: video.length,
  },
  config: {},
  audio: { artifactId, sampleRate: 16_000, channels: 1, durationUs, streamIndex: 1 },
  artifacts: [{ id: artifactId, kind: 'audio', ordinal: 0, mimeType: 'audio/wav', size: bytes.length, checksum, stageKey: 'audio_extraction', metadata: {} }],
  integrity: { algorithm: 'md5-base64', verified: true, artifacts: [{ id: artifactId, checksum, size: bytes.length, sizeVerified: true }] },
  availability: { requiredComplete: true, missingOptional: [], warnings: [] },
  versions: { manifest: 2, pipeline: 1, preset: 1, algorithms: {} },
  readiness: Object.fromEntries(['transcription', 'visual_analysis', 'subtitle_generation', 'recap_generation', 'translation', 'dubbing', 'clip_selection'].map((t) => [t, { status: 'ready', requires: [], missing: [] }])),
  partial: false,
}
await pool.query('INSERT INTO pipeline_manifests(run_id,schema_version,manifest) VALUES($1,2,$2)', [pipelineRunId, JSON.stringify(manifest)])

const { rows: [provider] } = await pool.query<{ id: string }>(
  `INSERT INTO ai_providers(name,provider_type,protocol,base_url,enabled,credential_ciphertext,credential_mask,credential_key_id,credential_version,credential_updated_at,health,created_by)
   VALUES($1,'openai_compatible','openai_compatible_transcriptions',$2,true,$3,'test•••••data',$4,1,now(),'healthy',$5) RETURNING id`,
  [`Preview mock STT ${randomUUID().slice(0, 6)}`, process.env.MOCK_PROVIDER_URL, encryptCredential('preview-mock-credential', keys), keys.activeKeyId, ownerId])
const { rows: [model] } = await pool.query<{ id: string }>(
  `INSERT INTO ai_models(provider_id,model_id,display_name,capabilities,enabled,pricing_unit,audio_cost_per_minute,pricing_currency,supported_languages,supported_audio_formats,max_audio_bytes,max_audio_seconds,timestamp_granularity,supports_language_detection,supports_diarization,priority)
   VALUES($1,'whisper-1','Mock speech-to-text','{"speech_to_text"}',true,'per_audio_minute','0.006000','USD','{"en","my"}','{"wav"}',26214400,600,'segment',true,false,10) RETURNING id`, [provider.id])
await pool.query("INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,fallback_authorized,enabled) VALUES('transcription','speech_to_text',$1,false,true) ON CONFLICT(purpose) DO UPDATE SET primary_model_id=EXCLUDED.primary_model_id,enabled=true", [model.id])

const created = await createTranscription(ownerId, projectId, randomUUID(), { pipelineRunId, language: 'en', consent: true, expectedProviderId: provider.id })
for (let guard = 0; guard < 10; guard += 1) {
  const { rows: [run] } = await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM transcription_runs WHERE id=$1', [created.run.id])
  await processTranscriptionRun({ runId: created.run.id, generation: run!.dispatch_generation })
  const { rows: [after] } = await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM transcription_runs WHERE id=$1', [created.run.id])
  if (after!.dispatch_generation === run!.dispatch_generation) break
}
const { rows: [finished] } = await pool.query<{ state: string }>('SELECT state FROM transcription_runs WHERE id=$1', [created.run.id])
if (finished?.state !== 'completed') throw new Error(`Review transcription did not complete: ${finished?.state}`)
const first = (await listSegments(ownerId, created.run.id, undefined, 1, 5)).segments[0]
if (first) await editSegment(ownerId, created.run.id, first.id, { text: `${first.text} [reviewed]` })
console.log(JSON.stringify({ projectId, runId: created.run.id, url: `/projects/${projectId}/transcript` }))
await pool.end()
