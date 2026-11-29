import { randomUUID } from 'node:crypto'
import { writeFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Worker } from 'bullmq'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { processingManifestSchema } from '../../shared/processing.js'
import type { ProbeMetadata } from '../../shared/processing.js'
import { generateMedia, type GeneratedOutput } from './engine.js'
import { getObjectStorage, type ObjectStorage } from '../storage/index.js'
import { getProcessingConfig, type ProcessingConfig } from './config.js'
import { createProcessingQueue, dispatchOutbox, queueName, redisConnection, type QueuePayload } from './queue.js'
import { prepareWorkspace, probeMedia, ProbeError, runSandbox, type ProbeInput } from './probe.js'
import { enqueueOutbox, processingTransaction, recordEvent, settleReservation, type JobRow } from './service.js'
import { reconcilePipelines } from '../pipeline/service.js'
import { startTranscriptionWorker, type TranscriptionRuntime } from '../transcription/worker.js'
import { purgeSourceCache, sweepSourceCache } from './workspace.js'

/** Persist real subprocess progress for a stage; never a fabricated timer. */
async function publishStageProgress(jobId: string, fraction: number) {
  const percent = Math.max(1, Math.min(99, Math.round(fraction * 100)))
  await pool.query("UPDATE pipeline_stages SET progress=$2,indeterminate=false,updated_at=now() WHERE job_id=$1 AND state='running' AND progress IS DISTINCT FROM $2", [jobId, percent]).catch(() => undefined)
}

async function cleanupPending(provider: ObjectStorage, jobId?: string) {
  const { rows } = await pool.query<{ id: string; object_key: string }>("SELECT g.id,g.object_key FROM processing_generated_artifacts g JOIN processing_jobs j ON j.id=g.job_id WHERE g.status='pending' AND (g.job_id=$1 OR $1::uuid IS NULL) AND (j.lease_token IS NULL OR j.lease_token<>g.attempt_id OR j.lease_expires_at<now()) ORDER BY g.created_at LIMIT 100", [jobId ?? null])
  for (const artifact of rows) {
    await provider.delete(artifact.object_key)
    await pool.query("DELETE FROM processing_generated_artifacts WHERE id=$1 AND status='pending'", [artifact.id])
  }
}

interface ClaimedJob { row: JobRow; input: ProbeInput }
export interface ProcessingRuntime { close(): Promise<void>; reconcile(): Promise<void>; closed: Promise<void> }
async function claim(payload: QueuePayload, config: ProcessingConfig): Promise<ClaimedJob | null> {
  return processingTransaction(async (client) => {
    const { rows: [row] } = await client.query<JobRow>('SELECT * FROM processing_jobs WHERE id=$1 FOR UPDATE', [payload.jobId])
    if (!row || row.status !== 'queued' || row.dispatch_generation !== payload.generation || row.available_at.getTime() > Date.now()) return null
    const { rows: [asset] } = await client.query('SELECT a.* FROM media_assets a JOIN projects p ON p.id=$2 JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=a.id WHERE a.id=$1 AND a.owner_id=$3 AND p.owner_id=$3 AND a.deleted_at IS NULL AND p.deleted_at IS NULL AND p.archived_at IS NULL AND a.upload_status=\'complete\' AND a.validation_status=\'pending_validation\' FOR UPDATE OF a', [row.asset_id, row.project_id, row.owner_id])
    if (!asset || !asset.final_etag || (asset.media_type !== 'video' && asset.media_type !== 'audio') || (row.type !== 'media_probe' && (!asset.codec_metadata?.probe || !asset.codec_metadata.probe.duration)) || ((row.type === 'audio_extract' || row.type === 'waveform_generate') && !asset.codec_metadata?.probe?.audioCodec) || (row.type !== 'media_probe' && row.type !== 'audio_extract' && row.type !== 'waveform_generate' && !asset.codec_metadata?.probe?.videoCodec)) {
      await client.query("UPDATE processing_jobs SET status='failed',error_code=$2,retryable=false,completed_at=now() WHERE id=$1", [row.id, 'MEDIA_NOT_READY'])
      await settleReservation(client, row.id, null)
      await client.query('DELETE FROM processing_outbox WHERE job_id=$1', [row.id])
      await recordEvent(client, row.id, 'failed')
      return null
    }
    const token = randomUUID()
    const { rows: [updated] } = await client.query<JobRow>("UPDATE processing_jobs SET status='running',progress=5,attempt_count=attempt_count+1,lease_token=$2,lease_expires_at=now()+($3::double precision*interval '1 millisecond'),heartbeat_at=now(),started_at=coalesce(started_at,now()),error_code=NULL,retryable=false WHERE id=$1 RETURNING *", [row.id, token, config.leaseMs])
    await client.query("INSERT INTO processing_attempts(id,job_id,number,status) VALUES($1,$2,$3,'running')", [token, row.id, updated.attempt_count])
    await client.query('DELETE FROM processing_outbox WHERE job_id=$1', [row.id])
    await recordEvent(client, row.id, 'started', token)
    return { row: updated, input: { key: asset.final_key, etag: asset.final_etag, size: Number(asset.size), checksum: asset.checksum } }
  })
}
async function finish(row: JobRow, output: ProbeMetadata | GeneratedOutput | null, error: ProbeError | null, config: ProcessingConfig) {
  await processingTransaction(async (client) => {
    const { rows: [authorized] } = await client.query('SELECT p.id FROM projects p JOIN project_media pm ON pm.project_id=p.id WHERE p.id=$1 AND p.owner_id=$2 AND pm.asset_id=$3 AND p.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF p', [row.project_id, row.owner_id, row.asset_id])
    const { rows: [current] } = await client.query<JobRow>('SELECT * FROM processing_jobs WHERE id=$1 AND lease_token=$2 AND lease_expires_at>now() FOR UPDATE', [row.id, row.lease_token])
    if (!current) return
    if (!authorized && !error) error = new ProbeError('MEDIA_NOT_READY')
    const cancelled = current.cancel_requested_at !== null || current.status === 'cancelling'
    const retry = !cancelled && error?.retryable && current.attempt_count < current.max_attempts
    const status = cancelled ? 'cancelled' : retry ? 'queued' : error ? 'failed' : 'completed'
    if (row.type === 'media_probe' && output && !cancelled && !error) {
      // Commit metadata, artifact and terminal transition atomically under the fenced lease.
      const probe = output as ProbeMetadata
      const asset = await client.query("UPDATE media_assets SET width=$2,height=$3,duration=$4,codec_metadata=coalesce(codec_metadata,'{}'::jsonb)||jsonb_build_object('probe',$5::jsonb),updated_at=now() WHERE id=$1 AND owner_id=$6 AND deleted_at IS NULL AND upload_status='complete' AND validation_status='pending_validation' RETURNING id", [current.asset_id, probe.width, probe.height, probe.duration, JSON.stringify(probe), current.owner_id])
      if (!asset.rowCount) error = new ProbeError('MEDIA_NOT_READY')
      else await client.query("INSERT INTO processing_artifacts(job_id,kind,metadata) VALUES($1,'probe_metadata',$2) ON CONFLICT(job_id,kind) DO NOTHING", [row.id, JSON.stringify(probe)])
    }
    if (row.type !== 'media_probe' && output && !cancelled && !error) {
      const generated = output as GeneratedOutput
      if (!processingManifestSchema.safeParse(generated.manifest).success || generated.manifest.artifacts.length !== generated.objects.length) throw new ProbeError('PROCESSING_OUTPUT_INVALID')
      const total = generated.objects.reduce((value, object) => value + object.dto.size, 0)
      await settleReservation(client, row.id, total)
      await client.query('INSERT INTO processing_analyses(job_id,kind,manifest) VALUES($1,$2,$3) ON CONFLICT(job_id) DO UPDATE SET manifest=EXCLUDED.manifest,kind=EXCLUDED.kind', [row.id, row.type, JSON.stringify(generated.manifest)])
      await client.query("UPDATE processing_generated_artifacts SET status='ready',updated_at=now() WHERE job_id=$1 AND attempt_id=$2 AND status='pending'", [row.id, row.lease_token])
    }
    if (cancelled || (error && !retry)) await settleReservation(client, row.id, null)
    const finalStatus = error && status === 'completed' ? 'failed' : status
    const delay = config.retryBaseMs * 2 ** Math.min(current.attempt_count - 1, 10)
    const metadata = row.type === 'media_probe' ? { probe: output } : output ? { version: 1, type: row.type, durationUs: (output as GeneratedOutput).manifest.durationUs, artifactCount: (output as GeneratedOutput).objects.length } : null
    const { rows: [updated] } = await client.query<JobRow>(`UPDATE processing_jobs SET status=$3,progress=$4,output_metadata=$5,error_code=$6,retryable=$7,lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,completed_at=${retry ? 'NULL' : 'now()'},available_at=now()+($8::double precision*interval '1 millisecond'),dispatch_generation=dispatch_generation+1 WHERE id=$1 AND lease_token=$2 RETURNING *`, [row.id, row.lease_token, finalStatus, finalStatus === 'completed' ? 100 : 0, finalStatus === 'completed' ? JSON.stringify(metadata) : null, cancelled ? null : error?.code ?? null, cancelled ? false : error?.retryable ?? false, delay])
    await client.query('UPDATE processing_attempts SET status=$2,error_code=$3,completed_at=now() WHERE id=$1', [row.lease_token, cancelled ? 'cancelled' : error ? 'failed' : 'completed', cancelled ? null : error?.code ?? null])
    await recordEvent(client, row.id, cancelled ? 'cancelled' : error ? 'failed' : 'completed', row.lease_token)
    if (retry) { await enqueueOutbox(client, updated); await recordEvent(client, row.id, 'retry_scheduled', row.lease_token) }
  })
}
export async function startProcessingWorker(config: ProcessingConfig = getProcessingConfig(), provider: ObjectStorage | null = getObjectStorage()): Promise<ProcessingRuntime> {
  if (process.getuid?.() === 0) throw new ProbeError('WORKER_ROOT_FORBIDDEN')
  if (!provider) throw new ProbeError('STORAGE_UNAVAILABLE', true)
  const lock = await pool.connect()
  let lockHeld = false
  const queue = createProcessingQueue(config)
  let worker: Worker<QueuePayload> | undefined
  let transcriptionRuntime: TranscriptionRuntime | undefined
  let active: AbortController | undefined
  let timer: NodeJS.Timeout | undefined
  let reconciling: Promise<void> | undefined
  let closing = false
  let activeJobId: string | null = null
  const healthPath = join(dirname(config.workspaceRoot), 'worker-status.json')
  const startedAt = new Date().toISOString()
  const closed = Promise.withResolvers<void>()
  let closeRuntime: (() => Promise<void>) | undefined
  const shutdown = new AbortController()
  const lockLost = () => {
    lockHeld = false
    shutdown.abort(new ProbeError('WORKER_SHUTDOWN', true))
    active?.abort(new ProbeError('WORKER_SHUTDOWN', true))
    void closeRuntime?.().catch(() => { console.error('PROCESSING_SHUTDOWN_FAILED') })
  }
  lock.on('error', lockLost)
  try {
    const { rows: [result] } = await lock.query('SELECT pg_try_advisory_lock(1837461,31) AS held')
    if (!result.held) throw new ProbeError('WORKER_ALREADY_RUNNING')
    lockHeld = true
    await prepareWorkspace(config)
    await purgeSourceCache(config)
    await runSandbox(null, AbortSignal.timeout(5000), config)
    await queue.waitUntilReady()
    await queue.setGlobalConcurrency(1)
    // Transcription nests inside this process but keeps its own BullMQ queue, concurrency and
    // reconcile timer, so external speech-to-text calls never compete with the media job slot above.
    // A start failure is logged and contained: transcription being unavailable must never stop
    // media processing from running.
    try { transcriptionRuntime = await startTranscriptionWorker() } catch { console.error('TRANSCRIPTION_WORKER_START_FAILED') }
    worker = new Worker<QueuePayload>(queueName, async (job) => {
      if (closing || shutdown.signal.aborted) return
      const claimed = await claim(job.data, config)
      if (!claimed) return
      const controller = new AbortController()
      if (closing || shutdown.signal.aborted) controller.abort(new ProbeError('WORKER_SHUTDOWN', true))
      active = controller
      activeJobId = claimed.row.id
      let heartbeatRunning = false
      const heartbeat = setInterval(() => {
        if (heartbeatRunning) return
        heartbeatRunning = true
        void processingTransaction(async (client) => {
          const { rows: [current] } = await client.query<JobRow>("UPDATE processing_jobs SET lease_expires_at=now()+($3::double precision*interval '1 millisecond'),heartbeat_at=now(),progress=greatest(progress,10) WHERE id=$1 AND lease_token=$2 AND lease_expires_at>now() AND status IN ('running','cancelling') RETURNING *", [claimed.row.id, claimed.row.lease_token, config.leaseMs])
          if (!current) controller.abort(new ProbeError('WORKER_LEASE_LOST', true))
          else if (current.cancel_requested_at || current.status === 'cancelling') controller.abort(new ProbeError('PROCESSING_CANCELLED'))
          else {
            await client.query('UPDATE processing_attempts SET heartbeat_at=now() WHERE id=$1', [claimed.row.lease_token])
            await recordEvent(client, claimed.row.id, 'heartbeat', claimed.row.lease_token)
          }
        }).catch(() => controller.abort(new ProbeError('WORKER_LEASE_LOST', true))).finally(() => { heartbeatRunning = false })
      }, config.heartbeatMs)
      heartbeat.unref()
      try {
        if (claimed.row.type === 'media_probe') {
          const output = await probeMedia(provider, claimed.input, controller.signal, { ...config, maxDurationSeconds: Math.min(config.maxDurationSeconds, claimed.row.input_config.maxDurationSeconds) }, claimed.row.owner_id)
          await finish(claimed.row, output, null, config)
        } else {
          const client = await pool.connect()
          let output: GeneratedOutput
          try {
            let lastPublished = 0
            output = await generateMedia({ client, provider, input: claimed.input, ownerId: claimed.row.owner_id, jobId: claimed.row.id, assetId: claimed.row.asset_id, attemptId: claimed.row.lease_token!, type: claimed.row.type, options: claimed.row.input_config, signal: controller.signal, config, onProgress: (fraction) => {
              // Throttle to whole-percent changes so progress writes stay cheap on long media.
              const percent = Math.round(fraction * 100)
              if (percent === lastPublished || percent >= 100 || percent < 1) return
              lastPublished = percent
              void publishStageProgress(claimed.row.id, fraction)
            } })
          } finally { client.release() }
          await finish(claimed.row, output, null, config)
        }
      } catch (error) {
        await finish(claimed.row, null, error instanceof ProbeError ? error : new ProbeError('PROCESSING_INTERNAL', true), config)
      } finally {
        clearInterval(heartbeat)
        active = undefined
        activeJobId = null
        if (claimed.row.type !== 'media_probe') await cleanupPending(provider, claimed.row.id)
      }
    }, { connection: redisConnection(config), prefix: config.prefix, concurrency: 1, lockDuration: config.leaseMs, stalledInterval: config.leaseMs, maxStalledCount: 1 })
    worker.on('error', () => {})
    const reconcile = async () => {
      if (closing || shutdown.signal.aborted) return
      if (reconciling) return reconciling
      reconciling = (async () => {
        await cleanupPending(provider)
        await lock.query('SELECT 1')
        // Pipeline scheduling is durable in PostgreSQL; Redis only delivers stage jobs.
        await reconcilePipelines(undefined, queue)
        await dispatchOutbox(queue, config)
        await sweepSourceCache(config)
        await writeFile(`${healthPath}.tmp`, JSON.stringify({ pid: process.pid, startedAt, lastHeartbeat: new Date().toISOString(), activeJobId }), { mode: 0o600 })
        await rename(`${healthPath}.tmp`, healthPath)
      })().finally(() => { reconciling = undefined })
      return reconciling
    }
    await worker.waitUntilReady()
    await reconcile()
    timer = setInterval(() => { void reconcile().catch(() => { console.error('PROCESSING_RECONCILE_FAILED') }) }, config.reconcileMs)
    timer.unref()
    closeRuntime = async () => {
      if (closing) return closed.promise
      closing = true
      clearInterval(timer)
      active?.abort(new ProbeError('WORKER_SHUTDOWN', true))
      try {
        await worker?.close()
        await reconciling?.catch(() => {})
        await transcriptionRuntime?.close().catch(() => { console.error('TRANSCRIPTION_WORKER_CLOSE_FAILED') })
        await queue.close()
      } finally {
        await purgeSourceCache(config).catch(() => undefined)
        await rm(healthPath, { force: true })
        lock.removeListener('error', lockLost)
        await releaseLock(lock, lockHeld)
        closed.resolve()
      }
    }
    return { reconcile, close: closeRuntime, closed: closed.promise }
  } catch (error) {
    clearInterval(timer)
    await worker?.close()
    await transcriptionRuntime?.close().catch(() => { console.error('TRANSCRIPTION_WORKER_CLOSE_FAILED') })
    await queue.close()
    lock.removeListener('error', lockLost)
    await releaseLock(lock, lockHeld)
    throw error
  }
}
async function releaseLock(lock: PoolClient, held: boolean) {
  try { if (held) await lock.query('SELECT pg_advisory_unlock(1837461,31)') }
  finally { lock.release() }
}
