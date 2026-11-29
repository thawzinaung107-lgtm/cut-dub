import 'dotenv/config'
import { Queue } from 'bullmq'
import type { ConnectionOptions } from 'bullmq'
import { pool } from '../../db/client.js'

/**
 * Durable dispatch for transcription. PostgreSQL is the application record; Redis only delivers
 * `{runId, generation}`. `transcription_outbox` is the transactional intent written in the same
 * transaction as every run state change that needs delivery, so losing Redis never loses accepted
 * work and re-dispatch keeps a deterministic `${runId}-${generation}` queue identity.
 */
export const TRANSCRIPTION_QUEUE_NAME = 'transcription-audio'

export interface TranscriptionConfig {
  redisUrl: string
  prefix: string
  /** Provider calls in flight per worker. External speech-to-text stays strictly serialized. */
  concurrency: number
  heartbeatMs: number
  leaseMs: number
  reconcileMs: number
  retryBaseMs: number
  maxAttempts: number
  /** Bounded audio bytes a single run may hold in memory for one provider request. */
  maxAudioBytes: number
  requestTimeoutMs: number
  maxResponseBytes: number
}

function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid transcription configuration: ${key}`)
  return value
}

export function getTranscriptionConfig(env: NodeJS.ProcessEnv = process.env): TranscriptionConfig {
  const redisUrl = env.TRANSCRIPTION_REDIS_URL ?? env.PROCESSING_REDIS_URL ?? 'redis://127.0.0.1:6386'
  const url = new URL(redisUrl)
  if (!['redis:', 'rediss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.search || url.hash) throw new Error('Transcription Redis must be loopback')
  const prefix = env.TRANSCRIPTION_QUEUE_PREFIX ?? 'capdub-phase4b'
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(prefix)) throw new Error('Invalid transcription queue prefix')
  const heartbeatMs = integer(env, 'TRANSCRIPTION_HEARTBEAT_MS', 5000, 500, 60000)
  const leaseMs = integer(env, 'TRANSCRIPTION_LEASE_MS', 60000, 5000, 600000)
  if (leaseMs < heartbeatMs * 3) throw new Error('Transcription lease must exceed three heartbeats')
  return {
    redisUrl, prefix, concurrency: integer(env, 'TRANSCRIPTION_CONCURRENCY', 1, 1, 8), heartbeatMs, leaseMs,
    reconcileMs: integer(env, 'TRANSCRIPTION_RECONCILE_MS', 5000, 500, 60000),
    retryBaseMs: integer(env, 'TRANSCRIPTION_RETRY_BASE_MS', 5000, 100, 300000),
    maxAttempts: 3,
    maxAudioBytes: integer(env, 'TRANSCRIPTION_MAX_AUDIO_BYTES', 256 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
    requestTimeoutMs: integer(env, 'TRANSCRIPTION_REQUEST_TIMEOUT_MS', 120000, 1000, 600000),
    maxResponseBytes: integer(env, 'TRANSCRIPTION_MAX_RESPONSE_BYTES', 8 * 1024 * 1024, 1024, 64 * 1024 * 1024),
  }
}

export interface TranscriptionQueuePayload { runId: string; generation: number }

export function transcriptionRedisConnection(config: TranscriptionConfig): ConnectionOptions {
  const url = new URL(config.redisUrl)
  return {
    host: url.hostname === '[::1]' ? '::1' : url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: Number(url.pathname.slice(1) || 0),
    maxRetriesPerRequest: null,
    connectTimeout: 3000,
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  }
}

export function createTranscriptionQueue(config: TranscriptionConfig = getTranscriptionConfig()) {
  const queue = new Queue<TranscriptionQueuePayload>(TRANSCRIPTION_QUEUE_NAME, {
    connection: { ...transcriptionRedisConnection(config), maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1500 },
    prefix: config.prefix,
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  })
  // Connection failures must be observable to callers, never an unhandled EventEmitter error.
  queue.on('error', () => {})
  return queue
}

/**
 * Reclaims runs whose lease expired. A dead worker cannot report an outcome it never observed: a run
 * interrupted mid-provider-call becomes `outcome_unknown`, and only genuinely transient preparation
 * work is retried automatically. Its running chunk is failed so a retry or resume can re-admit it.
 */
export async function recoverStalledTranscriptions(config: TranscriptionConfig = getTranscriptionConfig()): Promise<number> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query<{ id: string; state: string; dispatch_generation: number; attempt_count: number; max_attempts: number; lease_token: string | null; cancel_requested_at: Date | null }>(
      "SELECT id,state,dispatch_generation,attempt_count,max_attempts,lease_token,cancel_requested_at FROM transcription_runs WHERE state IN ('preparing_audio','transcribing','merging','validating','cancelling') AND (lease_expires_at IS NULL OR lease_expires_at < now()) FOR UPDATE SKIP LOCKED")
    for (const row of rows) {
      const unknownOutcome = row.state === 'transcribing' || row.state === 'merging' || row.state === 'validating'
      const cancelled = row.cancel_requested_at !== null || row.state === 'cancelling'
      const retry = !cancelled && !unknownOutcome && row.attempt_count < row.max_attempts
      const state = cancelled ? 'cancelled' : retry ? 'queued' : unknownOutcome ? 'outcome_unknown' : 'failed'
      const failureCode = cancelled ? null : unknownOutcome ? 'TRANSCRIPT_OUTCOME_UNKNOWN' : 'TRANSCRIPT_INTERRUPTED'
      const delay = config.retryBaseMs * 2 ** Math.max(0, Math.min(row.attempt_count - 1, 10))
      await client.query(
        `UPDATE transcription_chunks SET state=$3,error_code=coalesce(error_code,'TRANSCRIPT_INTERRUPTED'),retryable=true,lease_token=NULL,lease_expires_at=NULL,updated_at=now()
          WHERE run_id=$1 AND state='running' AND (lease_token IS NULL OR lease_token=$2)`, [row.id, row.lease_token, cancelled ? 'cancelled' : retry ? 'queued' : 'failed'])
      const { rows: [updated] } = await client.query<{ dispatch_generation: number }>(
        `UPDATE transcription_runs SET state=$2,lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,current_chunk=NULL,
           failure_code=coalesce($3,failure_code),failure_retryable=$4,completed_at=${retry ? 'NULL' : 'now()'},
           dispatch_generation=dispatch_generation+1,available_at=now()+($5::double precision*interval '1 millisecond'),updated_at=now()
         WHERE id=$1 RETURNING dispatch_generation`,
        [row.id, state, failureCode, !cancelled && retry, delay])
      await client.query("INSERT INTO transcription_events(run_id,event_type,detail) VALUES($1,$2,$3)", [row.id, retry ? 'retry_scheduled' : cancelled ? 'cancelled' : 'stalled', JSON.stringify({ previousState: row.state })])
      if (retry) await client.query('INSERT INTO transcription_outbox(run_id,generation,available_at) VALUES($1,$2,now()+($3::double precision*interval \'1 millisecond\')) ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL', [row.id, updated.dispatch_generation, delay])
      else await client.query('DELETE FROM transcription_outbox WHERE run_id=$1', [row.id])
    }
    await client.query('COMMIT')
    return rows.length
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

/**
 * Dispatches every queued generation whose availability time has passed, including previously
 * published rows: an acknowledged Redis job can be lost independently of PostgreSQL.
 */
export async function dispatchTranscriptionOutbox(queue: Queue<TranscriptionQueuePayload>, config: TranscriptionConfig = getTranscriptionConfig()): Promise<number> {
  await recoverStalledTranscriptions(config)
  const { rows } = await pool.query<{ id: string; dispatch_generation: number }>(
    `SELECT r.id,r.dispatch_generation FROM transcription_runs r
       JOIN transcription_outbox o ON o.run_id=r.id AND o.generation=r.dispatch_generation
      WHERE r.state='queued' AND r.available_at<=now() AND o.available_at<=now()
      ORDER BY o.available_at,r.created_at LIMIT 50`)
  let dispatched = 0
  for (const row of rows) {
    const queueJobId = `${row.id}-${row.dispatch_generation}`
    const existing = await queue.getJob(queueJobId)
    if (existing) {
      const state = await existing.getState()
      if (state !== 'completed' && state !== 'failed') continue
      await existing.remove()
    }
    await queue.add('transcribe', { runId: row.id, generation: row.dispatch_generation }, { jobId: queueJobId })
    await pool.query('UPDATE transcription_runs SET queue_job_id=$3,updated_at=now() WHERE id=$1 AND dispatch_generation=$2', [row.id, row.dispatch_generation, queueJobId])
    await pool.query('UPDATE transcription_outbox SET published_at=now(),dispatch_count=dispatch_count+1 WHERE run_id=$1 AND generation=$2', [row.id, row.dispatch_generation])
    dispatched += 1
  }
  return dispatched
}
