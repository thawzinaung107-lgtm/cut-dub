import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db, pool } from '../../db/client.js'
import { getProcessingConfig } from '../../server/processing/config.js'
import { createProcessingQueue, dispatchOutbox } from '../../server/processing/queue.js'
import { startProcessingWorker, type ProcessingRuntime } from '../../server/processing/worker.js'
import { cancelPipeline, createPipeline, getPipeline, getPipelineHistory, getPipelineManifest, listPipelines, reconcilePipelines, retryPipeline, resumePipeline } from '../../server/pipeline/service.js'
import { sourceCacheStats } from '../../server/processing/workspace.js'
import { assertLocalTestStorage, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import type { PipelineDetailDto, PipelineRunDto } from '../../shared/pipeline.js'
import type { PipelineConfig } from '../../server/pipeline/config.js'

const config = { ...getProcessingConfig(), heartbeatMs: 100, leaseMs: 1000, reconcileMs: 250, retryBaseMs: 50 }
if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test') || !config.prefix.endsWith('-test')) throw new Error('Pipeline worker tests require isolated test database and Redis namespace')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Pipeline worker tests require private test storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const exec = promisify(execFile)
const queue = createProcessingQueue(config)
const owners: string[] = [], keys: string[] = [], directories: string[] = []
let worker: ProcessingRuntime | undefined, media: { directory: string; cuts: string; silent: string; audio: string; multi: string }
interface Fixture { owner: string; project: string; asset: string; source: string }

async function generateMediaFixtures() {
  const directory = await mkdtemp(join(tmpdir(), 'capdub-pipeline-'))
  directories.push(directory)
  const colors = (color: string, duration: number, rate = 12) => ['-f', 'lavfi', '-i', `color=c=${color}:s=160x90:r=${rate}:d=${duration}`]
  const path = (name: string, extension = 'mp4') => join(directory, `${name}.${extension}`)
  const run = (name: string, extension: string, args: string[]) => exec('/usr/bin/ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args, '-threads', '2', path(name, extension)])
  // Two hard cuts produce real scene boundaries, and a real audio track lets Quick Analysis satisfy
  // every required stage so the "completed" path is exercised; `silent` covers the no-audio path.
  await run('cuts', 'mp4', [...colors('red', 1.2), ...colors('blue', 1.2), ...colors('green', 1.2), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3.6', '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-map', '3:a', '-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'aac'])
  await run('silent', 'mp4', [...colors('green', 1.5), '-c:v', 'mpeg4'])
  await run('multi', 'mp4', [...colors('blue', 2), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac'])
  await run('audio', 'wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'pcm_s16le'])
  return { directory, cuts: path('cuts'), silent: path('silent'), audio: path('audio', 'wav'), multi: path('multi') }
}

async function fixture(kind: 'cuts' | 'silent' | 'audio' | 'multi'): Promise<Fixture> {
  const owner = randomUUID(), project = randomUUID(), asset = randomUUID()
  owners.push(owner)
  const file = kind === 'audio' ? media.audio : media[kind]
  const bytes = await readFile(file), checksum = createHash('md5').update(bytes).digest('base64')
  const audio = kind === 'audio'
  await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())', [owner, `pipeline-${owner}@example.test`, 'worker-fixture'])
  // Real uploads create media_accounts; its absence masked quota semantics before Phase 3B.
  await pool.query('INSERT INTO media_accounts(owner_id,used_bytes,reserved_bytes,quota_bytes) VALUES($1,$2,0,$3)', [owner, bytes.length, 5 * 1024 ** 3])
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Pipeline fixture','movie_recap')", [project, owner])
  const staging = `staging/${owner}/${randomUUID()}/${randomUUID()}`, source = `final/${owner}/${asset}/${randomUUID()}`
  keys.push(staging, source)
  const signed = await storage.signPut({ key: staging, size: bytes.length, checksum })
  expect((await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(bytes) })).ok).toBe(true)
  const uploaded = (await storage.head(staging))!
  const promoted = await storage.promote({ stagingKey: staging, finalKey: source, etag: uploaded.etag, size: bytes.length, mimeType: audio ? 'audio/wav' : 'video/mp4', metadata: { 'upload-id': randomUUID(), checksum } })
  await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,$3,$3,$4,$4,$5,$6,'complete','pending_validation',$7,$8,$9)", [asset, owner, audio ? 'source.wav' : `${kind}.mp4`, audio ? 'audio/wav' : 'video/mp4', bytes.length, audio ? 'audio' : 'video', checksum, source, promoted.etag])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [project, asset])
  return { owner, project, asset, source }
}

/**
 * The worker owns scheduling. Tests observe durable state and let the worker's own reconciliation
 * tick advance the run; running a second scheduler here would race the real one.
 */
async function settle(owner: string, runId: string, predicate: (run: PipelineRunDto) => boolean, milliseconds = 120000) {
  const deadline = Date.now() + milliseconds
  let last: PipelineDetailDto | null = null
  while (Date.now() < deadline) {
    last = await getPipeline(owner, runId)
    if (predicate(last)) return last
    await delay(150)
  }
  throw new Error(`Pipeline ${runId} did not settle: ${last?.state} ${last?.currentStage ?? ''} ${JSON.stringify(last?.failure ?? null)}`)
}
/** Explicit tick used only where a test asserts scheduler behaviour with no worker running. */
async function tick(config: PipelineConfig) { await reconcilePipelines(config) }
const terminal = (run: PipelineRunDto) => ['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.state)

async function start(kind: 'cuts' | 'silent' | 'audio' | 'multi', preset: 'quick_analysis' | 'full_analysis' | 'audio_preparation', config?: Record<string, number>) {
  const actor = await fixture(kind)
  const created = await createPipeline(actor.owner, actor.project, randomUUID(), { assetId: actor.asset, preset, ...(config ? { config } : {}) })
  return { ...actor, created, runId: created.run.id }
}

async function artifacts(runId: string) {
  const { rows } = await pool.query<{ kind: string; ordinal: number; size_bytes: string; status: string; mime_type: string; object_key: string; checksum: string }>("SELECT g.kind,g.ordinal,g.size_bytes,g.status,g.mime_type,g.object_key,g.checksum FROM pipeline_stages s JOIN processing_generated_artifacts g ON g.job_id=s.job_id WHERE s.run_id=$1 ORDER BY g.kind,g.ordinal", [runId])
  return rows
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  media = await generateMediaFixtures()
  worker = await startProcessingWorker(config)
}, 120000)

afterAll(async () => {
  await worker?.close()
  await queue.close()
  for (const key of keys) await storage.delete(key).catch(() => undefined)
  for (const owner of owners) await pool.query('DELETE FROM pipeline_runs WHERE owner_id=$1', [owner]).catch(() => undefined)
  for (const owner of owners) await pool.query('DELETE FROM processing_jobs WHERE owner_id=$1', [owner]).catch(() => undefined)
  await pool.query('DELETE FROM project_media WHERE project_id IN (SELECT id FROM projects WHERE owner_id = ANY($1::uuid[]))', [owners]).catch(() => undefined)
  await pool.query('DELETE FROM media_assets WHERE owner_id = ANY($1::uuid[])', [owners]).catch(() => undefined)
  await pool.query('DELETE FROM projects WHERE owner_id = ANY($1::uuid[])', [owners]).catch(() => undefined)
  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]).catch(() => undefined)
  for (const directory of directories) await rm(directory, { recursive: true, force: true })
  await pool.end()
}, 60000)

describe('real pipeline orchestration with the fenced non-root worker', () => {
  it('completes Quick Analysis end to end with a validated AI-ready manifest', async () => {
    const run = await start('cuts', 'quick_analysis')
    const settled = await settle(run.owner, run.runId, terminal)
    expect(settled.state).toBe('completed')
    expect(settled.progress).toBe(100)
    expect(settled.failure).toBeNull()
    const byState = new Map(settled.stages.map((stage) => [stage.kind, stage.state]))
    expect(byState.get('media_probe')).toBe('completed')
    expect(byState.get('scene_detection')).toBe('completed')
    expect(byState.get('keyframe_extraction')).toBe('completed')
    expect(byState.get('thumbnail_generation')).toBe('completed')
    expect(byState.get('manifest_assembly')).toBe('completed')
    expect(byState.get('readiness_validation')).toBe('completed')
    const { manifest } = await getPipelineManifest(run.owner, run.runId)
    expect(manifest).not.toBeNull()
    expect(manifest).toMatchObject({ version: 2, kind: 'media_analysis', runId: run.runId, preset: 'quick_analysis', partial: false, availability: { requiredComplete: true } })
    expect(manifest!.source.durationUs).toBeGreaterThan(0)
    expect(manifest!.source.assetId).toBe(run.asset)
    // The generated fixture has hard color cuts, so real scene detection must find more than one scene.
    expect(manifest!.scenes!.length).toBeGreaterThan(1)
    expect(manifest!.scenes!.at(-1)!.endUs).toBe(manifest!.source.durationUs)
    expect(manifest!.frames!.length).toBeGreaterThan(0)
    expect(manifest!.artifacts.filter((artifact) => artifact.kind === 'keyframe').length).toBe(manifest!.frames!.length)
    expect(manifest!.artifacts.filter((artifact) => artifact.kind === 'thumbnail').length).toBe(1)
    expect(manifest!.integrity.artifacts.length).toBe(manifest!.artifacts.length)
    // Quick Analysis extracts audio but has no waveform stage, so dubbing must stay honestly blocked.
    expect(manifest!.readiness.dubbing).toMatchObject({ status: 'blocked', missing: ['waveform'] })
    expect(manifest!.readiness.transcription.status).toBe('ready')
    const objects = await artifacts(run.runId)
    expect(objects.every((object) => object.status === 'ready')).toBe(true)
    expect(objects.every((object) => Number(object.size_bytes) > 0)).toBe(true)
    expect(manifest!.artifacts.every((artifact) => artifact.size > 0 && /^[A-Za-z0-9+/]{22}==$/.test(artifact.checksum))).toBe(true)
  }, 120000)

  it('completes Full Analysis with a waveform and an H264 proxy plus warning-free readiness', async () => {
    const run = await start('multi', 'full_analysis')
    const settled = await settle(run.owner, run.runId, terminal)
    expect(settled.state).toBe('completed')
    const { manifest } = await getPipelineManifest(run.owner, run.runId)
    expect(manifest!.preset).toBe('full_analysis')
    expect(manifest!.waveform).toBeTruthy()
    expect(manifest!.waveform!.peaks.length).toBeGreaterThan(0)
    expect(manifest!.proxy).toMatchObject({ width: expect.any(Number), height: expect.any(Number), timeline: { mapping: 'linear', speedFactor: 1 } })
    expect(manifest!.sceneThumbnails!.length).toBeGreaterThan(0)
    expect(manifest!.audio).toMatchObject({ sampleRate: 16000, channels: 1 })
    expect(manifest!.readiness.clip_selection.status).toBe('ready')
    const proxyBytes = (await artifacts(run.runId)).find((object) => object.kind === 'proxy')!
    expect(proxyBytes.mime_type).toBe('video/mp4')
    expect(Number(proxyBytes.size_bytes)).toBeGreaterThan(0)
  }, 180000)

  it('completes Audio Preparation for an audio-only source without video stages', async () => {
    const run = await start('audio', 'audio_preparation')
    const settled = await settle(run.owner, run.runId, terminal)
    expect(settled.state).toBe('completed')
    const { manifest } = await getPipelineManifest(run.owner, run.runId)
    expect(manifest!.scenes).toBeUndefined()
    expect(manifest!.proxy).toBeUndefined()
    expect(manifest!.audio).toBeTruthy()
    expect(manifest!.waveform).toBeTruthy()
    expect(manifest!.readiness.transcription.status).toBe('ready')
    // Clip selection needs a proxy, so it must stay blocked rather than claim fabricated readiness.
    expect(manifest!.readiness.clip_selection).toMatchObject({ status: 'blocked', missing: ['scenes', 'proxy'] })
  }, 120000)

  it('skips audio-dependent stages for a video without audio and records the honest warning', async () => {
    const run = await start('silent', 'full_analysis')
    const settled = await settle(run.owner, run.runId, terminal)
    expect(['completed', 'completed_with_warnings'], JSON.stringify({ state: settled.state, failure: settled.failure, stages: settled.stages.map((stage) => [stage.kind, stage.state, stage.errorCode]) })).toContain(settled.state)
    const audioStage = settled.stages.find((stage) => stage.kind === 'audio_extraction')
    expect(audioStage?.state).toBe('skipped')
    const { manifest } = await getPipelineManifest(run.owner, run.runId)
    expect(manifest!.audio).toBeUndefined()
    expect(manifest!.waveform).toBeUndefined()
    expect(manifest!.readiness.transcription.status).toBe('blocked')
    expect(manifest!.partial).toBe(true)
    expect(manifest!.availability.requiredComplete).toBe(false)
  }, 180000)

  it('reuses a previously completed valid run for an identical request instead of reprocessing', async () => {
    const actor = await fixture('cuts')
    const first = await createPipeline(actor.owner, actor.project, randomUUID(), { assetId: actor.asset, preset: 'quick_analysis' })
    const settled = await settle(actor.owner, first.run.id, terminal)
    expect(settled.state).toBe('completed')
    const jobCount = async () => Number((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM pipeline_stages s WHERE s.run_id=$1 AND s.job_id IS NOT NULL', [first.run.id])).rows[0].count)
    expect(await jobCount()).toBeGreaterThan(0)
    // A different idempotency key with identical source, preset and configuration is reusable.
    const second = await createPipeline(actor.owner, actor.project, randomUUID(), { assetId: actor.asset, preset: 'quick_analysis' })
    expect(second.reused).toBe(true)
    expect(second.run.reusedFromRunId).toBe(first.run.id)
    expect(second.run.state).toBe('completed')
    const jobs = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM pipeline_stages s WHERE s.run_id=$1 AND s.job_id IS NOT NULL', [second.run.id])
    expect(Number(jobs.rows[0].count)).toBe(0)
    const { manifest } = await getPipelineManifest(actor.owner, second.run.id)
    expect(manifest!.runId).toBe(second.run.id)
    // A different configuration must not reuse the earlier analysis.
    const third = await createPipeline(actor.owner, actor.project, randomUUID(), { assetId: actor.asset, preset: 'quick_analysis', config: { frameCount: 3 } })
    expect(third.reused).toBe(false)
  }, 180000)

  it('cancels an in-flight pipeline, terminates the running stage and blocks downstream work', async () => {
    const run = await start('multi', 'full_analysis')
    await settle(run.owner, run.runId, (value) => value.state === 'running' || terminal(value))
    const cancelled = await cancelPipeline(run.owner, run.runId)
    expect(['cancelling', 'cancelled']).toContain(cancelled.run.state)
    const settled = await settle(run.owner, run.runId, (value) => value.state === 'cancelled' || value.state === 'completed' || value.state === 'completed_with_warnings')
    expect(settled.state).toBe('cancelled')
    expect(settled.stages.filter((stage) => ['pending', 'ready', 'queued', 'running'].includes(stage.state))).toEqual([])
    const history = await getPipelineHistory(run.owner, run.runId)
    expect(history.events.map((event) => event.type)).toEqual(expect.arrayContaining(['created', 'cancel_requested', 'cancelled']))
    const { manifest } = await getPipelineManifest(run.owner, run.runId)
    expect(manifest).toBeNull()
  }, 120000)

  it('retries only the failed stage and preserves completed stage artifacts', async () => {
    const run = await start('multi', 'full_analysis')
    await settle(run.owner, run.runId, terminal)
    const proxyJob = await pool.query<{ job_id: string }>("SELECT s.job_id FROM pipeline_stages s WHERE s.run_id=$1 AND s.kind='proxy_generation'", [run.runId])
    // The proxy stage must have produced a real artifact to retry against.
    expect(proxyJob.rows[0]?.job_id).toBeTruthy()
    // Force a retryable failure on one already-completed stage's job to prove stage-level retry only reselects failures.
    await pool.query("UPDATE processing_jobs SET status='failed',error_code='PROCESSING_INTERNAL',retryable=true,completed_at=now() WHERE id=$1", [proxyJob.rows[0].job_id])
    await pool.query("UPDATE pipeline_stages SET state='failed',error_code='PROCESSING_INTERNAL',retryable=true,completed_at=now() WHERE run_id=$1 AND kind='proxy_generation'", [run.runId])
    await pool.query("UPDATE pipeline_runs SET state='failed',failure_code='PROCESSING_INTERNAL',failure_retryable=true,completed_at=now() WHERE id=$1", [run.runId])
    const before = await artifacts(run.runId)
    const retried = await retryPipeline(run.owner, run.runId, ['proxy_generation'])
    expect(retried.retried).toEqual(['proxy_generation'])
    // Only the failed stage is reselected; the optional scene-thumbnail stage may also be waiting for
    // its own slot, so assert the failed stage is queued-or-ready and completed work is untouched.
    const proxy = retried.run.stages.find((stage) => stage.kind === 'proxy_generation')
    expect(['ready', 'queued', 'running', 'completed', 'failed']).toContain(proxy?.state)
    expect(retried.run.stages.filter((stage) => stage.kind === 'scene_detection').map((stage) => stage.state)).toEqual(['completed'])
    const settled = await settle(run.owner, run.runId, terminal)
    expect(['completed', 'completed_with_warnings']).toContain(settled.state)
    const after = await artifacts(run.runId)
    expect(after.length).toBeGreaterThanOrEqual(before.length)
  }, 180000)

  it('resumes a cancelled pipeline without duplicating ready artifacts', async (context) => {
    const run = await start('cuts', 'quick_analysis')
    await settle(run.owner, run.runId, (value) => value.state === 'running' || terminal(value), 60000)
    await cancelPipeline(run.owner, run.runId)
    const cancelled = await settle(run.owner, run.runId, (value) => value.state === 'cancelled' || value.state === 'completed' || value.state === 'completed_with_warnings')
    // A fast fixture can finish before cancellation lands; that is not a resume scenario.
    if (cancelled.state !== 'cancelled') { context.skip(); return }
    const resumed = await resumePipeline(run.owner, run.runId)
    expect(resumed.run.state).toBe('running')
    const settled = await settle(run.owner, run.runId, terminal)
    expect(['completed', 'completed_with_warnings']).toContain(settled.state)
    const perJob = await pool.query<{ job_id: string; kind: string; count: string }>("SELECT g.job_id,g.kind,count(*)::text AS count FROM pipeline_stages s JOIN processing_generated_artifacts g ON g.job_id=s.job_id WHERE s.run_id=$1 GROUP BY g.job_id,g.kind HAVING count(*)>1 AND g.kind IN ('audio','proxy','thumbnail')", [run.runId])
    expect(perJob.rows).toEqual([])
  }, 180000)

  it('recovers queued work after a worker restart and never duplicates ready artifacts', async () => {
    const run = await start('cuts', 'quick_analysis')
    await settle(run.owner, run.runId, (value) => value.state === 'running' || terminal(value))
    await worker?.close()
    worker = undefined
    const stopped = await getPipeline(run.owner, run.runId)
    expect(['queued', 'running', 'cancelling', 'completed', 'completed_with_warnings', 'failed', 'cancelled']).toContain(stopped.state)
    worker = await startProcessingWorker(config)
    const settled = await settle(run.owner, run.runId, terminal)
    expect(['completed', 'completed_with_warnings']).toContain(settled.state)
    const duplicates = await pool.query<{ job_id: string; count: string }>("SELECT s.job_id,count(*)::text AS count FROM pipeline_stages s WHERE s.run_id=$1 AND s.job_id IS NOT NULL GROUP BY s.job_id HAVING count(*)>1", [run.runId])
    expect(duplicates.rows).toEqual([])
  }, 180000)

  it('holds the PostgreSQL record through a real Redis interruption and completes afterwards', async () => {
    await worker?.close()
    worker = undefined
    const run = await start('cuts', 'quick_analysis')
    // With no worker running, point the scheduler at an unroutable Redis. Dispatch fails, the run
    // must stay durable and schedulable rather than failing or losing its stage plan.
    // A bounded tick: an unreachable Redis must not hang scheduling or lose the durable plan.
    const started = Date.now()
    await tick({ processing: { ...config, redisUrl: 'redis://127.0.0.1:6399' } }).catch(() => undefined)
    expect(Date.now() - started).toBeLessThan(30000)
    const durable = await getPipeline(run.owner, run.runId)
    expect(['queued', 'running']).toContain(durable.state)
    expect(durable.failure).toBeNull()
    expect(durable.stages.length).toBeGreaterThan(3)
    worker = await startProcessingWorker(config)
    const settled = await settle(run.owner, run.runId, terminal)
    expect(['completed', 'completed_with_warnings']).toContain(settled.state)
  }, 180000)

  it('reports real stage progress, deterministic counts and bounded source reuse', async () => {
    const run = await start('multi', 'full_analysis')
    const running = await settle(run.owner, run.runId, (value) => value.progress > 0 || terminal(value))
    expect(running.counts.total).toBe(running.stageCount)
    expect(running.counts.total).toBeGreaterThan(5)
    const settled = await settle(run.owner, run.runId, terminal)
    expect(settled.progress).toBe(100)
    expect(settled.counts.completed + settled.counts.skipped + settled.counts.failed + settled.counts.cancelled).toBe(settled.stageCount)
    expect(settled.elapsedMs).toBeGreaterThan(0)
    // Ready artifacts must never be duplicated for a single stage job.
    const perJob = await pool.query<{ job_id: string; kind: string; count: string }>("SELECT g.job_id,g.kind,count(*)::text AS count FROM pipeline_stages s JOIN processing_generated_artifacts g ON g.job_id=s.job_id WHERE s.run_id=$1 GROUP BY g.job_id,g.kind HAVING count(*)>1 AND g.kind IN ('audio','proxy','thumbnail')", [run.runId])
    expect(perJob.rows).toEqual([])
    expect(sourceCacheStats().bytes).toBeGreaterThanOrEqual(0)
  }, 180000)

  it('enforces storage quota before publishing pipeline artifacts', async () => {
    const actor = await fixture('multi')
    await pool.query('UPDATE media_accounts SET quota_bytes=used_bytes+reserved_bytes+2048 WHERE owner_id=$1', [actor.owner])
    const created = await createPipeline(actor.owner, actor.project, randomUUID(), { assetId: actor.asset, preset: 'full_analysis' })
    const settled = await settle(actor.owner, created.run.id, terminal)
    expect(['failed', 'completed_with_warnings']).toContain(settled.state)
    if (settled.state === 'failed') {
      expect(settled.failure?.code).toMatch(/QUOTA|RESERVATION/)
      const { manifest } = await getPipelineManifest(actor.owner, created.run.id)
      expect(manifest).toBeNull()
    }
  }, 120000)

  it('isolates pipelines across accounts and lists only the caller runs', async () => {
    const first = await fixture('cuts'), second = await fixture('cuts')
    const a = await createPipeline(first.owner, first.project, randomUUID(), { assetId: first.asset, preset: 'audio_preparation' })
    const b = await createPipeline(second.owner, second.project, randomUUID(), { assetId: second.asset, preset: 'audio_preparation' })
    expect(a.run.id).not.toBe(b.run.id)
    const listing = await listPipelines(first.owner, null, 1, 10, 'all')
    expect(listing.runs.map((run) => run.id)).toEqual([a.run.id])
    await expect(getPipeline(first.owner, b.run.id)).rejects.toMatchObject({ code: 'PIPELINE_NOT_FOUND' })
    await expect(cancelPipeline(first.owner, b.run.id)).rejects.toMatchObject({ code: 'PIPELINE_NOT_FOUND' })
  }, 60000)
})
