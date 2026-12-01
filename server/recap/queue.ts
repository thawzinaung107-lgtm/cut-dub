import 'dotenv/config'
import { Queue, type ConnectionOptions } from 'bullmq'
import { pool } from '../../db/client.js'
import { recoverRecapLeases } from './worker.js'
export const RECAP_QUEUE_NAME = 'recap-script'
export interface RecapConfig { redisUrl: string; prefix: string; concurrency: number; heartbeatMs: number; leaseMs: number; reconcileMs: number; retryBaseMs: number; maxAttempts: number }
function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) { const raw = env[key]; if (raw === undefined) return fallback; const value = Number(raw); if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid recap configuration: ${key}`); return value }
export function getRecapConfig(env: NodeJS.ProcessEnv = process.env): RecapConfig {
 const redisUrl = env.RECAP_REDIS_URL ?? env.PROCESSING_REDIS_URL ?? 'redis://127.0.0.1:6386', url = new URL(redisUrl)
 if (!['redis:', 'rediss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.search || url.hash || !/^\/?\d*$/.test(url.pathname)) throw new Error('Recap Redis must be loopback')
 const prefix = env.RECAP_QUEUE_PREFIX ?? 'capdub-phase4d'
 if (!/^[a-zA-Z0-9-]{1,80}$/.test(prefix)) throw new Error('Invalid recap queue prefix')
 const heartbeatMs = integer(env, 'RECAP_HEARTBEAT_MS', 5000, 500, 60000), leaseMs = integer(env, 'RECAP_LEASE_MS', 60000, 5000, 600000)
 if (leaseMs < heartbeatMs * 3) throw new Error('Recap lease must exceed three heartbeats')
 return { redisUrl, prefix, concurrency: integer(env, 'RECAP_CONCURRENCY', 1, 1, 8), heartbeatMs, leaseMs, reconcileMs: integer(env, 'RECAP_RECONCILE_MS', 5000, 500, 60000), retryBaseMs: integer(env, 'RECAP_RETRY_BASE_MS', 5000, 100, 300000), maxAttempts: 3 }
}
export interface RecapQueuePayload { runId: string; generation: number }
export function recapRedisConnection(config: RecapConfig): ConnectionOptions { const u = new URL(config.redisUrl); return { host: u.hostname === '[::1]' ? '::1' : u.hostname, port: Number(u.port || 6379), username: u.username ? decodeURIComponent(u.username) : undefined, password: u.password ? decodeURIComponent(u.password) : undefined, db: Number(u.pathname.slice(1) || 0), maxRetriesPerRequest: null, connectTimeout: 3000, ...(u.protocol === 'rediss:' ? { tls: {} } : {}) } }
export function createRecapQueue(config = getRecapConfig()) { const queue = new Queue<RecapQueuePayload>(RECAP_QUEUE_NAME, { connection: { ...recapRedisConnection(config), maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1500 }, prefix: config.prefix, defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true } }); queue.on('error', () => {}); return queue }
export async function recoverStalledRecaps(config = getRecapConfig()): Promise<number> { return recoverRecapLeases(config) }
export async function dispatchRecapOutbox(queue: Queue<RecapQueuePayload>, config = getRecapConfig()): Promise<number> {
 await recoverStalledRecaps(config)
 const { rows } = await pool.query<{ id: string; dispatch_generation: number }>(`SELECT r.id,r.dispatch_generation FROM recap_runs r JOIN recap_outbox o ON o.run_id=r.id AND o.generation=r.dispatch_generation WHERE r.state='queued' AND r.available_at<=now() AND o.available_at<=now() ORDER BY o.available_at,r.created_at LIMIT 50`)
 let count = 0
 for (const row of rows) {
  const jobId = `${row.id}-${row.dispatch_generation}`, existing = await queue.getJob(jobId)
  if (existing) { const state = await existing.getState(); if (state !== 'completed' && state !== 'failed') continue; await existing.remove() }
  await queue.add('recap', { runId: row.id, generation: row.dispatch_generation }, { jobId })
  await pool.query('UPDATE recap_outbox SET published_at=now(),dispatch_count=dispatch_count+1 WHERE run_id=$1 AND generation=$2', [row.id, row.dispatch_generation]); count++
 }
 return count
}
