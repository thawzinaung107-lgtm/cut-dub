import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import type { FastifyInstance } from 'fastify'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { setTimeout as sleep } from 'node:timers/promises'
import { db, pool } from '../../db/client.js'
import { buildServer } from '../../server/app.js'
import { config as serverConfig } from '../../server/config.js'
import { getProcessingConfig } from '../../server/processing/config.js'
import { createProcessingQueue } from '../../server/processing/queue.js'
import { startProcessingWorker, type ProcessingRuntime } from '../../server/processing/worker.js'
import { assertLocalTestStorage, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import type { ProcessingInput, ProcessingJob, ProcessingType } from '../../shared/processing.js'
import { generateIntelligenceFixtures, type GeneratedIntelligenceFixtures } from './intelligence-fixtures.js'

const processing = { ...getProcessingConfig(), prefix: 'capdub-intelligence-api-test', heartbeatMs: 100, leaseMs: 1000, reconcileMs: 250, retryBaseMs: 50 }
if (serverConfig.NODE_ENV !== 'test' || !new URL(serverConfig.DATABASE_URL).pathname.endsWith('_test') || !getProcessingConfig().prefix.endsWith('-test')) throw new Error('Intelligence API requires isolated database and queue')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Intelligence API requires private test storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const queue = createProcessingQueue(processing)
const password = 'Intelligence-API-fixture-2026!'
const ids: string[] = [], jobs: string[] = [], keys: string[] = []
interface Actor { id: string; cookie: string; csrf: string; address: string }
let app: FastifyInstance, worker: ProcessingRuntime | undefined, files: GeneratedIntelligenceFixtures, hash: string
async function actor(address: string): Promise<Actor> {
  const id = randomUUID(), email = `intelligence-${id}@example.test`
  ids.push(id)
  await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())', [id, email, hash])
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(login.statusCode).toBe(200)
  return { id, address, cookie: login.cookies.map((item) => `${item.name}=${item.value}`).join('; '), csrf: login.cookies.find((item) => item.name === 'capdub_csrf')!.value }
}
function request(who: Actor | null, method: 'GET' | 'POST', url: string, payload?: unknown, idempotency = randomUUID()) {
  return app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, remoteAddress: who?.address ?? '127.0.0.211', headers: { ...(who ? { cookie: who.cookie, 'x-csrf-token': who.csrf } : {}), 'idempotency-key': idempotency } })
}
function withoutCsrf(who: Actor, url: string, body: unknown) {
  return app.inject({ method: 'POST', url, payload: body as Record<string, unknown>, remoteAddress: who.address, headers: { cookie: who.cookie, 'idempotency-key': randomUUID() } })
}
async function uploaded(who: Actor) {
  const created = await request(who, 'POST', '/api/v1/projects', { title: 'Private intelligence project', type: 'movie_recap' })
  expect(created.statusCode).toBe(201)
  const projectId = created.json().project.id as string
  const bytes = await files.bytes('multi'), checksum = createHash('md5').update(bytes).digest('base64')
  const response = await request(who, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'private-multi.mp4', mimeType: 'video/mp4', size: bytes.length, checksum })
  expect(response.statusCode).toBe(201)
  const { id, assetId } = response.json() as { id: string; assetId: string }
  const { rows: [upload] } = await pool.query<{ staging_key: string }>('SELECT staging_key FROM media_uploads WHERE id=$1', [id])
  const { rows: [asset] } = await pool.query<{ final_key: string }>('SELECT final_key FROM media_assets WHERE id=$1', [assetId])
  keys.push(upload.staging_key, asset.final_key)
  const signed = await request(who, 'POST', `/api/v1/media/uploads/${id}/url`, { checksum })
  expect(signed.statusCode).toBe(200)
  const put = await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(bytes) })
  expect(put.ok).toBe(true)
  expect((await request(who, 'POST', `/api/v1/media/uploads/${id}/complete`, {})).statusCode).toBe(200)
  return { projectId, assetId }
}
async function submit(who: Actor, projectId: string, assetId: string, type: ProcessingType, input?: ProcessingInput, key = randomUUID()) {
  const response = await request(who, 'POST', `/api/v1/projects/${projectId}/processing-jobs`, { assetId, type, ...(input ? { config: input } : {}) }, key)
  if (response.statusCode === 201) jobs.push(response.json().job.id)
  return response
}
async function finish(who: Actor, id: string, ms = 35000): Promise<ProcessingJob> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const status = await request(who, 'GET', `/api/v1/processing-jobs/${id}`)
    expect(status.statusCode).toBe(200)
    const job = status.json().job as ProcessingJob
    if (['completed', 'failed', 'cancelled'].includes(job.status)) return job
    await sleep(250)
  }
  throw new Error(`HTTP intelligence job did not settle: ${id}`)
}
async function probed(who: Actor) {
  const { projectId, assetId } = await uploaded(who)
  const response = await submit(who, projectId, assetId, 'media_probe')
  expect(response.statusCode).toBe(201)
  expect((await finish(who, response.json().job.id)).status).toBe('completed')
  return { projectId, assetId }
}
beforeAll(async () => {
  if (process.getuid?.() === 0) throw new Error('Run intelligence API integration with nonroot worker')
  await migrate(db, { migrationsFolder: './migrations' })
  files = await generateIntelligenceFixtures()
  hash = await argon2.hash(password)
  app = await buildServer()
  worker = await startProcessingWorker(processing)
}, 60000)
afterAll(async () => {
  await worker?.close()
  for (const id of jobs) {
    const { rows: [job] } = await pool.query<{ dispatch_generation: number }>('SELECT dispatch_generation FROM processing_jobs WHERE id=$1', [id])
    for (let n = 1; n <= (job?.dispatch_generation ?? 0); n++) await (await queue.getJob(`${id}-${n}`))?.remove()
    const { rows } = await pool.query<{ object_key: string }>('SELECT object_key FROM processing_generated_artifacts WHERE job_id=$1', [id])
    keys.push(...rows.map((row) => row.object_key))
  }
  await queue.close()
  for (const key of new Set(keys)) await storage.delete(key)
  await app?.close()
  for (const owner of ids) {
    await pool.query('DELETE FROM processing_jobs WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM project_media WHERE asset_id IN (SELECT id FROM media_assets WHERE owner_id=$1)', [owner])
    await pool.query('DELETE FROM media_uploads WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM media_assets WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM audit_events WHERE user_id=$1', [owner])
    await pool.query('DELETE FROM users WHERE id=$1', [owner])
  }
  if (files) await files.close()
  await pool.end()
}, 60000)

describe('authenticated private intelligence HTTP API and actual worker', () => {
  it('requires a completed real probe before all six generations and rejects invalid configurations', async () => {
    const owner = await actor('127.0.0.201')
    const { projectId, assetId } = await uploaded(owner)
    await worker!.close(); worker = undefined
    for (const type of ['scene_detect', 'keyframe_extract', 'thumbnail_generate', 'audio_extract', 'waveform_generate', 'proxy_generate'] as const) {
      const premature = await submit(owner, projectId, assetId, type)
      expect(premature.statusCode).toBe(409)
      expect(premature.json().error).toBe('PROCESSING_PROBE_REQUIRED')
    }
    worker = await startProcessingWorker(processing)
    const probe = await submit(owner, projectId, assetId, 'media_probe')
    expect((await finish(owner, probe.json().job.id)).status).toBe('completed')
    for (const input of [{ frameCount: 0 }, { frameCount: 121 }, { sceneThreshold: 2 }, { minSceneSeconds: 0.1 }, { timeUs: 999999999 }, { audioStreamIndex: 128 }, { unsupported: '/etc/passwd' }]) {
      expect((await submit(owner, projectId, assetId, 'keyframe_extract', input as ProcessingInput)).statusCode).toBe(400)
    }
    const queued = await submit(owner, projectId, assetId, 'scene_detect', { maxScenes: 3 })
    expect(queued.statusCode).toBe(201)
    expect((await finish(owner, queued.json().job.id)).status).toBe('completed')
    const result = (await request(owner, 'GET', `/api/v1/processing-jobs/${queued.json().job.id}/results`)).json().result
    expect(result.scenes[0].startUs).toBe(0)
    expect(result.scenes.at(-1).endUs).toBe(result.durationUs)
    expect(result.scenes.length).toBeLessThanOrEqual(3)
  }, 120000)
  it('authorizes generated object listings and signed URLs without exposing private keys', async () => {
    const owner = await actor('127.0.0.202'), stranger = await actor('127.0.0.203')
    const { projectId, assetId } = await probed(owner)
    const createPath = `/api/v1/projects/${projectId}/processing-jobs`
    const body = { assetId, type: 'thumbnail_generate', config: { timeUs: 500000 } }
    expect((await request(null, 'POST', createPath, body)).statusCode).toBe(401)
    expect((await withoutCsrf(owner, createPath, body)).statusCode).toBe(403)
    expect((await request(stranger, 'POST', createPath, body)).statusCode).toBe(404)
    const key = randomUUID()
    const first = await submit(owner, projectId, assetId, 'thumbnail_generate', { timeUs: 500000 }, key)
    expect(first.statusCode).toBe(201)
    const id = first.json().job.id as string
    const repeated = await submit(owner, projectId, assetId, 'thumbnail_generate', { timeUs: 500000 }, key)
    expect(repeated.statusCode).toBe(201)
    expect(repeated.json().job.id).toBe(id)
    expect((await submit(owner, projectId, assetId, 'thumbnail_generate', { timeUs: 600000 }, key)).statusCode).toBe(409)
    expect((await finish(owner, id)).status).toBe('completed')
    const result = await request(owner, 'GET', `/api/v1/processing-jobs/${id}/results`)
    const listing = await request(owner, 'GET', `/api/v1/processing-jobs/${id}/artifacts`)
    expect(listing.statusCode).toBe(200)
    expect(listing.json().artifacts).toEqual(result.json().result.artifacts)
    expect(listing.json()).toMatchObject({ total: 1, page: 1, pageSize: 20 })
    const emptyPage = await request(owner, 'GET', `/api/v1/processing-jobs/${id}/artifacts?page=2&pageSize=1`)
    expect(emptyPage.json()).toMatchObject({ artifacts: [], total: 1, page: 2, pageSize: 1 })
    const artifact = listing.json().artifacts[0]
    expect(artifact).toMatchObject({ kind: 'thumbnail', mimeType: 'image/jpeg', metadata: { timeUs: 500000 } })
    const path = `/api/v1/processing-jobs/${id}/artifacts/${artifact.id}/url`
    for (const suffix of [`/api/v1/processing-jobs/${id}`, `/api/v1/processing-jobs/${id}/results`, `/api/v1/processing-jobs/${id}/artifacts`, path]) {
      expect((await request(stranger, 'GET', suffix)).statusCode).toBe(404)
      expect((await request(null, 'GET', suffix)).statusCode).toBe(401)
    }
    expect((await request(owner, 'GET', `/api/v1/processing-jobs/${id}/artifacts/${randomUUID()}/url`)).statusCode).toBe(404)
    const signed = await request(owner, 'GET', path)
    expect(signed.statusCode).toBe(200)
    expect(Date.parse(signed.json().expiresAt)).toBeGreaterThan(Date.now())
    const downloaded = await fetch(signed.json().url)
    expect(downloaded.status).toBe(200)
    const content = Buffer.from(await downloaded.arrayBuffer())
    expect(content.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(content.length).toBe(artifact.size)
    expect(createHash('md5').update(content).digest('base64')).toBe(artifact.checksum)
    const foreignProject = await probed(stranger)
    const crossJob = await submit(stranger, foreignProject.projectId, foreignProject.assetId, 'thumbnail_generate')
    expect(crossJob.statusCode).toBe(201)
    expect((await finish(stranger, crossJob.json().job.id)).status).toBe('completed')
    expect((await request(stranger, 'GET', `/api/v1/processing-jobs/${crossJob.json().job.id}/artifacts/${artifact.id}/url`)).statusCode).toBe(404)
    for (const data of [listing.json(), result.json()]) expect(JSON.stringify(data)).not.toMatch(/object_key|final\/|STORAGE_SECRET_ACCESS_KEY|lease_token|queue_job_id/)
    expect(new URL(signed.json().url).pathname).toContain('/final/')
    const account = await pool.query('SELECT reserved_bytes,used_bytes FROM media_accounts WHERE owner_id=$1', [owner.id])
    expect(account.rows[0].reserved_bytes).toBe('0')
    expect(Number(account.rows[0].used_bytes)).toBeGreaterThanOrEqual(content.length)
  }, 120000)
  it('returns all six operation-specific manifests and private artifact URLs', async () => {
    const owner = await actor('127.0.0.204'), { projectId, assetId } = await probed(owner)
    const cases = [
      { type: 'scene_detect', config: { maxScenes: 5 }, kind: null },
      { type: 'keyframe_extract', config: { frameCount: 2 }, kind: 'keyframe' },
      { type: 'thumbnail_generate', config: { timeUs: 250000 }, kind: 'thumbnail' },
      { type: 'audio_extract', config: {}, kind: 'audio' },
      { type: 'waveform_generate', config: {}, kind: null },
      { type: 'proxy_generate', config: {}, kind: 'proxy' },
    ] as const
    for (const sample of cases) {
      const created = await submit(owner, projectId, assetId, sample.type, sample.config)
      expect(created.statusCode).toBe(201)
      const id = created.json().job.id
      expect((await finish(owner, id)).status).toBe('completed')
      const response = await request(owner, 'GET', `/api/v1/processing-jobs/${id}/results`)
      expect(response.statusCode).toBe(200)
      expect(response.json().result).toMatchObject({ version: 1, configVersion: 1, type: sample.type, sourceAssetId: assetId, config: sample.config, source: { durationUs: expect.any(Number), streams: expect.any(Array) }, partial: false, artifacts: expect.any(Array), durationUs: expect.any(Number) })
      const { result } = response.json()
      expect(Number.isSafeInteger(result.durationUs)).toBe(true)
      if (sample.type === 'scene_detect') expect(result.scenes.length).toBeGreaterThan(0)
      if (sample.type === 'waveform_generate') expect(result.waveform.peaks.some((peak: number) => peak > 0)).toBe(true)
      if (sample.kind) {
        expect(result.artifacts[0].kind).toBe(sample.kind)
        const link = await request(owner, 'GET', `/api/v1/processing-jobs/${id}/artifacts/${result.artifacts[0].id}/url`)
        expect(link.statusCode).toBe(200)
        expect((await fetch(link.json().url)).status).toBe(200)
      } else expect(result.artifacts).toHaveLength(0)
    }
  }, 120000)
})
