import { spawn, execFile } from 'node:child_process'
import { createServer, connect, type Socket } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db, pool } from '../../db/client.js'
import { getProcessingConfig } from '../../server/processing/config.js'
import { createProcessingQueue, dispatchOutbox } from '../../server/processing/queue.js'
import { cancelJob, createJob, getJob, getResults, listJobs, retryJob } from '../../server/processing/service.js'
import { startProcessingWorker, type ProcessingRuntime } from '../../server/processing/worker.js'
import { assertLocalTestStorage, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import type { ProcessingJob } from '../../shared/processing.js'

const config = { ...getProcessingConfig(), heartbeatMs: 100, leaseMs: 1000, reconcileMs: 250, retryBaseMs: 50 }
const dbName = new URL(process.env.DATABASE_URL!).pathname
if (process.env.NODE_ENV !== 'test' || !dbName.endsWith('_test') || !config.prefix.endsWith('-test')) throw new Error('Require isolated processing test database/queue')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Require real test storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const owners: string[] = [], keys: string[] = [], jobIds: string[] = []
const queue = createProcessingQueue(config)
let runtime: ProcessingRuntime | undefined, bytes: Buffer, directory: string
interface Fixture { owner: string; project: string; asset: string; final: string }
async function fixture(): Promise<Fixture> {
  const owner = randomUUID(), project = randomUUID(), asset = randomUUID()
  owners.push(owner)
  await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())', [owner, `processing-${owner}@example.test`, 'not-login-fixture'])
  await pool.query('INSERT INTO media_accounts(owner_id,used_bytes,reserved_bytes,quota_bytes) VALUES($1,$2,0,$3)', [owner, bytes.length, 5 * 1024 ** 3])
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Probe fixture','movie_recap')", [project, owner])
  const staging = `staging/${owner}/${randomUUID()}/${randomUUID()}`, final = `final/${owner}/${asset}/${randomUUID()}`
  keys.push(staging, final)
  const checksum = createHash('md5').update(bytes).digest('base64')
  const signed = await storage.signPut({ key: staging, size: bytes.length, checksum })
  expect((await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(bytes) })).ok).toBe(true)
  const head = (await storage.head(staging))!
  const promoted = await storage.promote({ stagingKey: staging, finalKey: final, etag: head.etag, size: bytes.length, mimeType: 'video/mp4', metadata: { 'upload-id': randomUUID(), checksum } })
  await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,'test.mp4','test.mp4','video/mp4','video/mp4',$3,'video','complete','pending_validation',$4,$5,$6)", [asset, owner, bytes.length, checksum, final, promoted.etag])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [project, asset])
  return { owner, project, asset, final }
}
async function submit(actor: Fixture) {
  const { job } = await createJob(actor.owner, actor.project, actor.asset, randomUUID())
  jobIds.push(job.id)
  return job
}
async function until(owner: string, id: string, predicate: (job: ProcessingJob) => boolean, milliseconds = 6000) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    const { job } = await getJob(owner, id)
    if (predicate(job)) return job
    await delay(30)
  }
  throw new Error(`Processing job did not reach expected state: ${id}`)
}
beforeAll(async () => {
  if (process.getuid?.() === 0) throw new Error('Run processing tests nonroot')
  await migrate(db, { migrationsFolder: './migrations' })
  directory = await mkdtemp(join(tmpdir(), 'capdub-worker-fixtures-'))
  await promisify(execFile)('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=12:d=0.25', '-c:v', 'mpeg4', '-threads', '2', join(directory, 'video.mp4')])
  bytes = await readFile(join(directory, 'video.mp4'))
})
afterAll(async () => {
  await runtime?.close()
  for (const id of jobIds) {
    const { rows: [row] } = await pool.query('SELECT dispatch_generation FROM processing_jobs WHERE id=$1', [id])
    if (row) for (let generation = 1; generation <= row.dispatch_generation; generation++) {
      const job = await queue.getJob(`${id}-${generation}`)
      if (job) await job.remove()
    }
  }
  await queue.close()
  for (const key of keys) await storage.delete(key)
  for (const owner of owners) {
    await pool.query('DELETE FROM processing_jobs WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM project_media WHERE asset_id IN (SELECT id FROM media_assets WHERE owner_id=$1)', [owner])
    await pool.query('DELETE FROM media_assets WHERE owner_id=$1', [owner])
    await pool.query('DELETE FROM users WHERE id=$1', [owner])
  }
  if (directory) await rm(directory, { recursive: true, force: true })
  await pool.end()
})
describe('real PostgreSQL Redis BullMQ worker lifecycle', () => {
  it('authorizes all service operations, idempotency and the DB active-owner invariant', async () => {
    const actor = await fixture(), foreign = await fixture(), key = randomUUID()
    const first = await createJob(actor.owner, actor.project, actor.asset, key)
    jobIds.push(first.job.id)
    expect((await createJob(actor.owner, actor.project, actor.asset, key)).job.id).toBe(first.job.id)
    await expect(createJob(actor.owner, actor.project, foreign.asset, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    await expect(createJob(actor.owner, actor.project, actor.asset, randomUUID())).rejects.toMatchObject({ code: 'PROCESSING_ACTIVE_LIMIT' })
    for (const operation of [getJob, getResults, cancelJob, retryJob]) await expect(operation(foreign.owner, first.job.id)).rejects.toMatchObject({ status: 404 })
    await expect(listJobs(foreign.owner, actor.project, 1, 10)).rejects.toMatchObject({ status: 404 })
    expect((await listJobs(actor.owner, actor.project, 1, 10)).total).toBe(1)
    expect((await cancelJob(actor.owner, first.job.id)).job.status).toBe('cancelled')
    await expect(retryJob(actor.owner, first.job.id)).rejects.toMatchObject({ code: 'PROCESSING_NOT_RETRYABLE' })
  })
  it('reconciles a lost Redis job, executes once and persists one atomic artifact', async () => {
    const actor = await fixture(), job = await submit(actor)
    await dispatchOutbox(queue, config)
    await (await queue.getJob(`${job.id}-1`))!.remove()
    runtime = await startProcessingWorker(config)
    const completed = await until(actor.owner, job.id, (value) => value.status === 'completed')
    expect(completed).toMatchObject({ progress: 100, attemptCount: 1, errorCode: null })
    await queue.add('media_probe', { jobId: job.id, generation: 1 }, { jobId: `${job.id}-duplicate` })
    await delay(100)
    await (await queue.getJob(`${job.id}-duplicate`))?.remove()
    expect((await getJob(actor.owner, job.id)).job.attemptCount).toBe(1)
    expect((await getResults(actor.owner, job.id)).result).toMatchObject({ width: 64, height: 48 })
    const artifact = await pool.query('SELECT * FROM processing_artifacts WHERE job_id=$1', [job.id])
    expect(artifact.rowCount).toBe(1)
    const asset = await pool.query('SELECT validation_status,codec_metadata FROM media_assets WHERE id=$1', [actor.asset])
    expect(asset.rows[0]).toMatchObject({ validation_status: 'pending_validation', codec_metadata: { probe: { width: 64 } } })
    expect(JSON.stringify(completed)).not.toMatch(/lease_token|final\/|queue_job|idempotency/)
    await expect(startProcessingWorker(config)).rejects.toMatchObject({ code: 'WORKER_ALREADY_RUNNING' })
    await runtime.close(); runtime = undefined
  })
  it('bounds automatic retries, preserves attempt history and accepts explicit retry', async () => {
    const actor = await fixture(), job = await submit(actor)
    await storage.delete(actor.final)
    runtime = await startProcessingWorker(config)
    const failed = await until(actor.owner, job.id, (value) => value.status === 'failed')
    expect(failed).toMatchObject({ attemptCount: 3, maxAttempts: 3, retryable: true, errorCode: 'STORAGE_UNAVAILABLE' })
    expect((await retryJob(actor.owner, job.id)).job).toMatchObject({ attemptCount: 3, maxAttempts: 6, status: 'queued' })
    await cancelJob(actor.owner, job.id)
    await runtime.close(); runtime = undefined
  })
  it('cancels a real running worker and records the cancelled attempt', async () => {
    const actor = await fixture(), job = await submit(actor)
    const blocker = await pool.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [actor.project])
    try {
      runtime = await startProcessingWorker(config)
      await until(actor.owner, job.id, (value) => value.status === 'running')
      expect((await cancelJob(actor.owner, job.id)).job.status).toBe('cancelling')
      await blocker.query('COMMIT')
      expect((await until(actor.owner, job.id, (value) => value.status === 'cancelled')).retryable).toBe(false)
      const artifacts = await pool.query('SELECT id FROM processing_artifacts WHERE job_id=$1', [job.id])
      expect(artifacts.rowCount).toBe(0)
    } finally {
      await blocker.query('ROLLBACK'); blocker.release()
      await runtime?.close(); runtime = undefined
    }
  })
  it('recovers an actually killed worker with fenced attempts and cleans partial workspace', async () => {
    const actor = await fixture(), job = await submit(actor)
    const blocker = await pool.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [actor.project])
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/processing/index.ts'], { env: { ...process.env, NODE_OPTIONS: '', PROCESSING_HEARTBEAT_MS: '100', PROCESSING_LEASE_MS: '1000', PROCESSING_RECONCILE_MS: '250' }, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = Promise.withResolvers<void>()
    child.once('exit', () => exited.resolve())
    try {
      await until(actor.owner, job.id, (value) => value.status === 'running')
      child.kill('SIGKILL')
      await exited.promise
      await blocker.query('COMMIT')
      await delay(1100)
      runtime = await startProcessingWorker(config)
      const recovered = await until(actor.owner, job.id, (value) => value.status === 'completed')
      expect(recovered.attemptCount).toBe(2)
      const attempts = await pool.query('SELECT status FROM processing_attempts WHERE job_id=$1 ORDER BY number', [job.id])
      expect(attempts.rows.map((row) => row.status)).toEqual(['stalled', 'completed'])
      expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
    } finally {
      child.kill('SIGKILL')
      await blocker.query('ROLLBACK'); blocker.release()
      await runtime?.close(); runtime = undefined
    }
  })
  it('retains database dispatch intent across real Redis connection interruption and reconciles after restoration', async () => {
    const actor = await fixture(), job = await submit(actor)
    const connections = new Set<Socket>()
    let connected = true
    const redis = new URL(config.redisUrl)
    const proxy = createServer((client) => {
      connections.add(client)
      if (!connected) { client.destroy(); return }
      const upstream = connect({ host: redis.hostname, port: Number(redis.port || 6379) })
      connections.add(upstream)
      const cleanup = () => { client.destroy(); upstream.destroy(); connections.delete(client); connections.delete(upstream) }
      client.on('error', cleanup); upstream.on('error', cleanup)
      client.on('close', cleanup); upstream.on('close', cleanup)
      client.pipe(upstream); upstream.pipe(client)
    })
    const listening = Promise.withResolvers<void>()
    proxy.once('error', listening.reject)
    proxy.listen(0, '127.0.0.1', listening.resolve)
    await listening.promise
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('Proxy failed')
    const interruptedConfig = { ...config, redisUrl: `redis://127.0.0.1:${address.port}` }
    const interrupted = createProcessingQueue(interruptedConfig)
    try {
      await interrupted.waitUntilReady()
      connected = false
      for (const socket of connections) socket.destroy()
      await delay(50)
      await expect(dispatchOutbox(interrupted, interruptedConfig)).rejects.toBeDefined()
      expect((await getJob(actor.owner, job.id)).job.status).toBe('queued')
      const intent = await pool.query('SELECT job_id FROM processing_outbox WHERE job_id=$1', [job.id])
      expect(intent.rowCount).toBe(1)
      connected = true
      await interrupted.disconnect()
      runtime = await startProcessingWorker(config)
      expect((await until(actor.owner, job.id, (value) => value.status === 'completed')).attemptCount).toBe(1)
      expect((await pool.query('SELECT id FROM processing_artifacts WHERE job_id=$1', [job.id])).rowCount).toBe(1)
      expect((await pool.query('SELECT job_id FROM processing_outbox WHERE job_id=$1', [job.id])).rowCount).toBe(0)
    } finally {
      connected = true
      await interrupted.disconnect().catch(() => {})
      await interrupted.close().catch(() => {})
      for (const socket of connections) socket.destroy()
      const closed = Promise.withResolvers<void>()
      proxy.close(() => closed.resolve())
      await closed.promise
      await runtime?.close(); runtime = undefined
    }
  })
})
