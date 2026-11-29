import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db, pool } from '../../db/client.js'
import { getProcessingConfig } from '../../server/processing/config.js'
import { createProcessingQueue } from '../../server/processing/queue.js'
import { cancelJob, createJob, getJob, getResults, retryJob } from '../../server/processing/service.js'
import { startProcessingWorker, type ProcessingRuntime } from '../../server/processing/worker.js'
import { assertLocalTestStorage, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import type { ProcessingInput, ProcessingJob, ProcessingManifest, ProcessingType } from '../../shared/processing.js'
import { generateIntelligenceFixtures, type GeneratedIntelligenceFixtures, type IntelligenceFixture } from './intelligence-fixtures.js'

const config = { ...getProcessingConfig(), prefix: 'capdub-intelligence-test', heartbeatMs: 100, leaseMs: 1000, reconcileMs: 250, retryBaseMs: 50 }
if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test') || !getProcessingConfig().prefix.endsWith('-test')) throw new Error('Intelligence worker requires isolated test database and Redis')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Intelligence worker requires private test storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const queue = createProcessingQueue(config)
const owners: string[] = [], jobIds: string[] = [], objectKeys: string[] = []
let files: GeneratedIntelligenceFixtures, worker: ProcessingRuntime | undefined
interface Fixture { owner: string; project: string; asset: string; source: string; staging: string }
async function fixture(kind: IntelligenceFixture): Promise<Fixture> {
  const owner = randomUUID(), project = randomUUID(), asset = randomUUID()
  owners.push(owner)
  const bytes = await files.bytes(kind), checksum = createHash('md5').update(bytes).digest('base64')
  const staging = `staging/${owner}/${randomUUID()}/${randomUUID()}`, source = `final/${owner}/${asset}/${randomUUID()}`
  objectKeys.push(staging, source)
  await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())', [owner, `intelligence-${owner}@example.test`, 'worker-fixture'])
  await pool.query('INSERT INTO media_accounts(owner_id,used_bytes,reserved_bytes,quota_bytes) VALUES($1,$2,0,$3)', [owner, bytes.length, 5 * 1024 ** 3])
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Intelligence fixture','movie_recap')", [project, owner])
  const signed = await storage.signPut({ key: staging, size: bytes.length, checksum })
  expect((await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(bytes) })).ok).toBe(true)
  const uploaded = (await storage.head(staging))!
  const promoted = await storage.promote({ stagingKey: staging, finalKey: source, etag: uploaded.etag, size: bytes.length, mimeType: kind === 'audio' ? 'audio/wav' : 'video/mp4', metadata: { 'upload-id': randomUUID(), checksum } })
  await pool.query('INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,$3,$3,$4,$4,$5,$6,\'complete\',\'pending_validation\',$7,$8,$9)', [asset, owner, `${kind}.${kind === 'audio' ? 'wav' : 'mp4'}`, kind === 'audio' ? 'audio/wav' : 'video/mp4', bytes.length, kind === 'audio' ? 'audio' : 'video', checksum, source, promoted.etag])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [project, asset])
  return { owner, project, asset, source, staging }
}
async function submit(f: Fixture, type: ProcessingType, input: ProcessingInput = {}) {
  const response = await createJob(f.owner, f.project, f.asset, randomUUID(), type, input)
  jobIds.push(response.job.id)
  return response.job
}
async function until(f: Fixture, id: string, predicate: (job: ProcessingJob) => boolean, ms = 35000): Promise<ProcessingJob> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const { job } = await getJob(f.owner, id)
    if (predicate(job)) return job
    await sleep(60)
  }
  throw new Error(`Timed out waiting for intelligence job ${id}: ${(await getJob(f.owner, id)).job.status}`)
}
async function completed(f: Fixture, type: ProcessingType, input: ProcessingInput = {}) {
  const job = await submit(f, type, input)
  const terminal = await until(f, job.id, (value) => ['completed', 'failed', 'cancelled'].includes(value.status))
  expect(terminal).toMatchObject({ status: 'completed', progress: 100, attemptCount: 1, errorCode: null })
  const result = (await getResults(f.owner, job.id)).result as ProcessingManifest
  if (type !== 'media_probe') expect(result).toMatchObject({ version: 1, configVersion: 1, sourceAssetId: f.asset, config: input, durationUs: expect.any(Number), source: { durationUs: expect.any(Number), streams: expect.any(Array) }, partial: false })
  return { job: terminal, result }
}
async function probed(kind: IntelligenceFixture) {
  const f = await fixture(kind)
  const { job } = await completed(f, 'media_probe')
  expect(job.outputMetadata?.probe).toBeTruthy()
  return f
}
async function bytesFor(jobId: string, artifactId: string) {
  const { rows: [row] } = await pool.query<{ object_key: string; checksum: string; size_bytes: string; status: string; mime_type: string }>('SELECT object_key,checksum,size_bytes,status,mime_type FROM processing_generated_artifacts WHERE job_id=$1 AND id=$2', [jobId, artifactId])
  expect(row.status).toBe('ready')
  objectKeys.push(row.object_key)
  const signed = await storage.signGet({ key: row.object_key, mimeType: row.mime_type, disposition: 'inline' })
  const response = await fetch(signed.url)
  expect(response.status).toBe(200)
  const content = Buffer.from(await response.arrayBuffer())
  expect(content.length).toBe(Number(row.size_bytes))
  expect(createHash('md5').update(content).digest('base64')).toBe(row.checksum)
  return content
}
function intervals(result: ProcessingManifest) {
  expect(result.scenes?.length).toBeGreaterThan(0)
  expect(result.scenes![0].startUs).toBe(0)
  expect(result.scenes!.at(-1)?.endUs).toBe(result.durationUs)
  result.scenes!.forEach((scene, index) => {
    expect(Number.isSafeInteger(scene.startUs) && Number.isSafeInteger(scene.endUs)).toBe(true)
    expect(scene.endUs).toBeGreaterThan(scene.startUs)
    expect(scene.durationUs).toBe(scene.endUs - scene.startUs)
    expect(scene.id).toMatch(/^scene-\d{4}$/)
    if (index) expect(scene.startUs).toBe(result.scenes![index - 1].endUs)
    expect(['detected', 'fallback']).toContain(scene.method)
  })
}
beforeAll(async () => {
  if (process.getuid?.() === 0) throw new Error('Intelligence worker must run nonroot')
  await migrate(db, { migrationsFolder: './migrations' })
  files = await generateIntelligenceFixtures()
  worker = await startProcessingWorker(config)
}, 60000)
afterAll(async () => {
  await worker?.close()
  for (const id of jobIds) {
    const { rows: [job] } = await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM processing_jobs WHERE id=$1', [id])
    for (let generation = 1; generation <= (job?.dispatch_generation ?? 0); generation++) await (await queue.getJob(`${id}-${generation}`))?.remove()
    const { rows } = await pool.query<{ object_key: string }>('SELECT object_key FROM processing_generated_artifacts WHERE job_id=$1', [id])
    objectKeys.push(...rows.map((row) => row.object_key))
  }
  await queue.close()
  for (const key of new Set(objectKeys)) await storage.delete(key)
  for (const owner of owners) {
    await pool.query('DELETE FROM processing_jobs WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM project_media WHERE asset_id IN (SELECT id FROM media_assets WHERE owner_id=$1)', [owner])
    await pool.query('DELETE FROM media_assets WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM users WHERE id=$1', [owner])
  }
  if (files) await files.close()
  await pool.end()
}, 60000)

describe('real FFmpeg intelligence pipeline with private objects and Redis worker', () => {
  it('detects distinct color cuts, bounds fade and long static scenes in integer microseconds', async () => {
    const f = await probed('cuts')
    const { result } = await completed(f, 'scene_detect', { minSceneSeconds: 0.5 })
    expect(result).toMatchObject({ version: 1, type: 'scene_detect', artifacts: [] })
    intervals(result)
    expect(result.scenes!.length).toBeGreaterThanOrEqual(3)
    expect(result.scenes!.some((scene) => scene.method === 'detected')).toBe(true)
    for (const kind of ['fade', 'long'] as const) {
      const clip = await probed(kind)
      const { result: bounded } = await completed(clip, 'scene_detect', { maxScenes: 5 })
      intervals(bounded)
      expect(bounded.scenes!.length).toBeLessThanOrEqual(5)
      if (kind === 'long') expect(bounded.scenes!.some((scene) => scene.method === 'fallback')).toBe(true)
    }
  }, 120000)
  it('extracts VFR keyframes and a rotated thumbnail as actual bounded JPEG objects', async () => {
    const f = await probed('vfr')
    const { job, result } = await completed(f, 'keyframe_extract', { frameCount: 3, minSceneSeconds: 0.2 })
    intervals(result)
    expect(result.frames).toHaveLength(3)
    expect(result.artifacts).toHaveLength(3)
    for (const [index, frame] of result.frames!.entries()) {
      expect(Number.isSafeInteger(frame.timeUs)).toBe(true)
      expect(frame.timeUs).toBeGreaterThanOrEqual(0)
      expect(frame.timeUs).toBeLessThan(result.durationUs)
      const artifact = result.artifacts[index]
      expect(artifact).toMatchObject({ id: frame.artifactId, kind: 'keyframe', ordinal: index, mimeType: 'image/jpeg', metadata: { timeUs: frame.timeUs } })
      expect(frame.sceneId).toBe(result.scenes!.find((scene) => frame.timeUs >= scene.startUs && frame.timeUs < scene.endUs)?.id)
      const jpeg = await bytesFor(job.id, artifact.id)
      expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
      expect(jpeg.length).toBe(artifact.size)
      expect(createHash('md5').update(jpeg).digest('base64')).toBe(artifact.checksum)
      const image = await probeBuffer(jpeg)
      expect(image.streams[0].codec_name).toBe('mjpeg')
      expect(image.streams[0].width).toBeGreaterThan(0)
      expect(image.streams[0].width).toBeLessThanOrEqual(768)
      expect(image.streams[0].height).toBeGreaterThan(0)
      expect(image.streams[0].height).toBeLessThanOrEqual(768)
    }
    const rotated = await probed('rotated')
    const { rows: [rotatedAsset] } = await pool.query<{ codec_metadata: { probe: { rotation: number } } }>('SELECT codec_metadata FROM media_assets WHERE id=$1', [rotated.asset])
    expect(Math.abs(rotatedAsset.codec_metadata.probe.rotation)).toBe(90)
    const thumbnail = await completed(rotated, 'thumbnail_generate', { timeUs: 500000 })
    expect(thumbnail.result.frames).toHaveLength(1)
    expect(thumbnail.result.frames![0].timeUs).toBe(500000)
    expect(thumbnail.result.artifacts[0].kind).toBe('thumbnail')
    const jpeg = await bytesFor(thumbnail.job.id, thumbnail.result.artifacts[0].id)
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(jpeg.length).toBeGreaterThan(100)
    expect(jpeg.length).toBeLessThan(1024 * 1024)
    const image = await probeBuffer(jpeg)
    expect(image.streams[0].codec_name).toBe('mjpeg')
    expect(image.streams[0].width).toBeGreaterThan(0)
    expect(image.streams[0].height).toBeGreaterThan(0)
  }, 120000)
  it('extracts first audio track as mono 16-kHz PCM WAV and computes actual waveform peaks', async () => {
    const f = await probed('multi')
    const audio = await completed(f, 'audio_extract')
    expect(audio.result.source.selectedAudioStreamIndex).toBe(1)
    expect(audio.result.source.streams.filter((stream) => stream.type === 'audio')).toHaveLength(2)
    const artifact = audio.result.artifacts[0]
    expect(artifact).toMatchObject({ kind: 'audio', mimeType: 'audio/wav', metadata: { channels: 1, sampleRate: 16000 } })
    const wav = await bytesFor(audio.job.id, artifact.id)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.readUInt16LE(20)).toBe(1)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(24)).toBe(16000)
    expect(wav.readUInt16LE(34)).toBe(16)
    const second = await completed(f, 'audio_extract', { audioStreamIndex: 2 })
    expect(second.result.source.selectedAudioStreamIndex).toBe(2)
    const secondWav = await bytesFor(second.job.id, second.result.artifacts[0].id)
    expect(secondWav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(createHash('sha256').update(secondWav).digest('hex')).not.toBe(createHash('sha256').update(wav).digest('hex'))
    const waveform = await completed(f, 'waveform_generate')
    expect(waveform.result.artifacts).toHaveLength(0)
    expect(waveform.result.waveform).toMatchObject({ sampleRate: 16000, samplesPerBucket: 1600 })
    const peaks = waveform.result.waveform!.peaks
    expect(peaks.length).toBeGreaterThan(10)
    expect(peaks.some((value) => value > 0.01)).toBe(true)
    expect(peaks.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)).toBe(true)
    const noAudio = await probed('silent')
    await expect(createJob(noAudio.owner, noAudio.project, noAudio.asset, randomUUID(), 'audio_extract')).rejects.toMatchObject({ code: 'PROCESSING_AUDIO_REQUIRED' })
  }, 120000)
  it('generates seekable H264/AAC proxy and preserves absence of audio on silent video', async () => {
    const f = await probed('multi')
    const { job, result } = await completed(f, 'proxy_generate')
    const artifact = result.artifacts[0]
    expect(artifact).toMatchObject({ kind: 'proxy', mimeType: 'video/mp4', metadata: { width: expect.any(Number), height: expect.any(Number), frameRate: expect.any(Number), audioCodec: 'aac' } })
    const proxy = await bytesFor(job.id, artifact.id)
    expect(proxy.includes(Buffer.from('moov'))).toBe(true)
    expect(proxy.indexOf(Buffer.from('moov'))).toBeLessThan(proxy.indexOf(Buffer.from('mdat')))
    const probe = await probeBuffer(proxy)
    expect(probe.streams.some((stream) => stream.codec_name === 'h264' && (stream.width ?? 0) <= 1280 && (stream.height ?? 0) <= 720)).toBe(true)
    expect(probe.streams.some((stream) => stream.codec_name === 'aac')).toBe(true)
    const silent = await probed('silent')
    const output = await completed(silent, 'proxy_generate')
    expect((await probeBuffer(await bytesFor(output.job.id, output.result.artifacts[0].id))).streams.some((stream) => stream.codec_name === 'aac')).toBe(false)
  }, 120000)
  it('rejects generation quotas, fences duplicate BullMQ delivery and releases cancelled reservations', async () => {
    const f = await probed('cuts')
    await pool.query('UPDATE media_accounts SET quota_bytes=used_bytes+reserved_bytes+512 WHERE owner_id=$1', [f.owner])
    await expect(createJob(f.owner, f.project, f.asset, randomUUID(), 'keyframe_extract', { frameCount: 2 })).rejects.toMatchObject({ code: 'MEDIA_QUOTA_EXCEEDED' })
    await pool.query('UPDATE media_accounts SET quota_bytes=used_bytes+reserved_bytes+10485760 WHERE owner_id=$1', [f.owner])
    await worker!.close(); worker = undefined
    const job = await submit(f, 'thumbnail_generate')
    const cancelled = await cancelJob(f.owner, job.id)
    expect(cancelled.job.status).toBe('cancelled')
    expect((await getResults(f.owner, job.id)).result).toBeNull()
    expect((await pool.query('SELECT reserved_bytes FROM media_accounts WHERE owner_id=$1', [f.owner])).rows[0].reserved_bytes).toBe('0')
    await expect(retryJob(f.owner, job.id)).rejects.toMatchObject({ code: 'PROCESSING_NOT_RETRYABLE' })
    worker = await startProcessingWorker(config)
    const complete = await completed(f, 'thumbnail_generate')
    await queue.add('media_probe', { jobId: complete.job.id, generation: 1 }, { jobId: `${complete.job.id}-duplicate` })
    await sleep(200)
    await (await queue.getJob(`${complete.job.id}-duplicate`))?.remove()
    expect((await getJob(f.owner, complete.job.id)).job.attemptCount).toBe(1)
    expect((await pool.query("SELECT count(*)::integer AS count FROM processing_generated_artifacts WHERE job_id=$1 AND status='ready'", [complete.job.id])).rows[0].count).toBe(1)
    expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
  }, 120000)
  it('retries a missing private source only after its object is restored', async () => {
    const f = await probed('multi')
    await storage.delete(f.source)
    const job = await submit(f, 'audio_extract')
    const failure = await until(f, job.id, (value) => value.status === 'failed', 45000)
    expect(failure).toMatchObject({ attemptCount: 3, retryable: true, errorCode: 'STORAGE_UNAVAILABLE' })
    expect((await getResults(f.owner, job.id)).result).toBeNull()
    const bytes = await files.bytes('multi'), checksum = createHash('md5').update(bytes).digest('base64')
    const source = (await storage.head(f.staging))!
    await storage.promote({ stagingKey: f.staging, finalKey: f.source, etag: source.etag, size: bytes.length, mimeType: 'video/mp4', metadata: { 'upload-id': randomUUID(), checksum } })
    const retried = await retryJob(f.owner, job.id)
    expect(retried.job).toMatchObject({ status: 'queued', attemptCount: 3, maxAttempts: 6 })
    expect((await until(f, job.id, (value) => value.status === 'completed')).attemptCount).toBe(4)
    expect((await getResults(f.owner, job.id)).result).toMatchObject({ type: 'audio_extract' })
    expect((await pool.query("SELECT count(*)::int AS count FROM processing_generated_artifacts WHERE job_id=$1 AND status='ready'", [job.id])).rows[0].count).toBe(1)
  }, 120000)
  it('cancels an active generation and deletes its uncommitted output', async () => {
    const f = await probed('long')
    await worker!.close(); worker = undefined
    const job = await submit(f, 'keyframe_extract', { frameCount: 12 })
    worker = await startProcessingWorker(config)
    await until(f, job.id, (value) => value.status === 'running')
    const blocker = await pool.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [f.project])
    try {
      expect((await cancelJob(f.owner, job.id)).job.status).toBe('cancelling')
      await blocker.query('COMMIT')
      expect((await until(f, job.id, (value) => value.status === 'cancelled')).retryable).toBe(false)
      await worker!.reconcile()
      expect((await getResults(f.owner, job.id)).result).toBeNull()
      expect((await pool.query('SELECT id FROM processing_generated_artifacts WHERE job_id=$1', [job.id])).rowCount).toBe(0)
      expect((await pool.query('SELECT reserved_bytes FROM media_accounts WHERE owner_id=$1', [f.owner])).rows[0].reserved_bytes).toBe('0')
      expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
    } finally {
      await blocker.query('ROLLBACK'); blocker.release()
      if (!worker) worker = await startProcessingWorker(config)
    }
  }, 120000)
  it('fences a killed worker, removes its real pending object and recovers generation', async () => {
    const f = await probed('multi')
    await worker!.close(); worker = undefined
    const job = await submit(f, 'keyframe_extract', { frameCount: 4 })
    const blocker = await pool.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [f.project])
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/processing/index.ts'], { env: { ...process.env, NODE_OPTIONS: '', PROCESSING_QUEUE_PREFIX: config.prefix, PROCESSING_HEARTBEAT_MS: '100', PROCESSING_LEASE_MS: '1000', PROCESSING_RECONCILE_MS: '250', PROCESSING_RETRY_BASE_MS: '50' }, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = Promise.withResolvers<void>()
    child.once('error', exited.reject); child.once('exit', () => exited.resolve())
    try {
      await until(f, job.id, (value) => value.status === 'running')
      const deadline = Date.now() + 30000
      let orphan: string | undefined
      while (Date.now() < deadline) {
        const { rows } = await pool.query<{ object_key: string }>("SELECT object_key FROM processing_generated_artifacts WHERE job_id=$1 AND status='pending' ORDER BY created_at LIMIT 1", [job.id])
        if (rows.length && await storage.head(rows[0].object_key)) { orphan = rows[0].object_key; break }
        await sleep(40)
      }
      expect(orphan).toBeTruthy()
      objectKeys.push(orphan!)
      child.kill('SIGKILL')
      await exited.promise
      await blocker.query('COMMIT')
      await sleep(1200)
      worker = await startProcessingWorker(config)
      const recovered = await until(f, job.id, (value) => value.status === 'completed', 45000)
      expect(recovered.attemptCount).toBe(2)
      await worker.reconcile()
      expect(await storage.head(orphan!)).toBeNull()
      expect((await pool.query("SELECT id FROM processing_generated_artifacts WHERE job_id=$1 AND status='pending'", [job.id])).rowCount).toBe(0)
      expect((await pool.query('SELECT status FROM processing_attempts WHERE job_id=$1 ORDER BY number', [job.id])).rows.map((row) => row.status)).toEqual(['stalled', 'completed'])
      expect((await getResults(f.owner, job.id)).result).toMatchObject({ type: 'keyframe_extract' })
      expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
    } finally {
      child.kill('SIGKILL')
      await blocker.query('ROLLBACK'); blocker.release()
      if (!worker) worker = await startProcessingWorker(config)
    }
  }, 120000)
})

async function probeBuffer(input: Buffer) {
  const child = spawn('/usr/bin/ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,width,height,sample_rate,channels', '-of', 'json', '-i', 'pipe:0'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const output: Buffer[] = [], errors: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => errors.push(chunk))
  child.stdin.end(input)
  const completion = Promise.withResolvers<number | null>()
  child.once('error', completion.reject); child.once('close', completion.resolve)
  const status = await completion.promise
  if (status !== 0) throw new Error(Buffer.concat(errors).toString())
  return JSON.parse(Buffer.concat(output).toString()) as { streams: { codec_name: string; width?: number; height?: number }[] }
}
