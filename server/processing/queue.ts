import { Queue } from 'bullmq'
import type { ConnectionOptions } from 'bullmq'
import { pool } from '../../db/client.js'
import { enqueueOutbox, processingTransaction, recordEvent, settleReservation, type JobRow } from './service.js'
import { getProcessingConfig, type ProcessingConfig } from './config.js'

export const queueName = 'media-probe'
export interface QueuePayload { jobId: string; generation: number }
export function redisConnection(config: ProcessingConfig): ConnectionOptions {
  const url = new URL(config.redisUrl)
  return { host: url.hostname === '[::1]' ? '::1' : url.hostname, port: Number(url.port || 6379), username: url.username ? decodeURIComponent(url.username) : undefined, password: url.password ? decodeURIComponent(url.password) : undefined, db: Number(url.pathname.slice(1) || 0), maxRetriesPerRequest: null, connectTimeout: 3000, ...(url.protocol === 'rediss:' ? { tls: {} } : {}) }
}
export function createProcessingQueue(config: ProcessingConfig = getProcessingConfig()) {
  const queue = new Queue<QueuePayload>(queueName, { connection: { ...redisConnection(config), maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1500 }, prefix: config.prefix, defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true } })
  // Connection failures are observable to the caller; never emit an unhandled EventEmitter error.
  queue.on('error', () => {})
  return queue
}
export async function recoverStalled(config: ProcessingConfig = getProcessingConfig()) {
  return processingTransaction(async (client) => {
    const { rows } = await client.query<JobRow>("SELECT * FROM processing_jobs WHERE status IN ('running','cancelling') AND lease_expires_at < now() FOR UPDATE SKIP LOCKED")
    for (const row of rows) {
      await client.query("UPDATE processing_attempts SET status='stalled',error_code='WORKER_STALLED',completed_at=now() WHERE id=$1 AND status='running'", [row.lease_token])
      await recordEvent(client, row.id, 'stalled', row.lease_token)
      const cancelled = row.status === 'cancelling' || row.cancel_requested_at !== null
      const retry = !cancelled && row.attempt_count < row.max_attempts
      const delay = config.retryBaseMs * 2 ** Math.min(row.attempt_count - 1, 10)
      if (!retry) await settleReservation(client, row.id, null)
      const { rows: [updated] } = await client.query<JobRow>(`UPDATE processing_jobs SET status=$2,lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,error_code=$3,retryable=$4,progress=0,completed_at=${retry ? 'NULL' : 'now()'},available_at=now()+($5::double precision*interval '1 millisecond'),dispatch_generation=dispatch_generation+1 WHERE id=$1 RETURNING *`, [row.id, cancelled ? 'cancelled' : retry ? 'queued' : 'failed', cancelled ? null : 'WORKER_STALLED', !cancelled, delay])
      if (retry) { await enqueueOutbox(client, updated); await recordEvent(client, row.id, 'retry_scheduled') }
      else { await client.query('DELETE FROM processing_outbox WHERE job_id=$1', [row.id]); await recordEvent(client, row.id, cancelled ? 'cancelled' : 'failed') }
    }
    return rows.length
  })
}
export async function dispatchOutbox(queue: Queue<QueuePayload>, config: ProcessingConfig = getProcessingConfig()) {
  await recoverStalled(config)
  // Inspect every queued row, not just unpublished outbox entries: Redis may have lost acknowledged data.
  const { rows } = await pool.query<JobRow>("SELECT j.* FROM processing_jobs j JOIN processing_outbox o ON o.job_id=j.id AND o.generation=j.dispatch_generation WHERE j.status='queued' AND j.available_at<=now() ORDER BY j.available_at,j.created_at LIMIT 100")
  for (const row of rows) {
    const queueId = `${row.id}-${row.dispatch_generation}`
    const existing = await queue.getJob(queueId)
    if (existing) {
      const state = await existing.getState()
      if (state === 'completed' || state === 'failed') await existing.remove()
      else continue
    }
    await queue.add(row.type, { jobId: row.id, generation: row.dispatch_generation }, { jobId: queueId })
    await pool.query('UPDATE processing_jobs SET queue_job_id=$3 WHERE id=$1 AND dispatch_generation=$2', [row.id, row.dispatch_generation, queueId])
    await pool.query('UPDATE processing_outbox SET published_at=now(),dispatch_count=dispatch_count+1 WHERE job_id=$1 AND generation=$2', [row.id, row.dispatch_generation])
  }
}
