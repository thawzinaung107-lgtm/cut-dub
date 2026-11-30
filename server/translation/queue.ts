import 'dotenv/config'
import { Queue, type ConnectionOptions } from 'bullmq'
import { pool } from '../../db/client.js'
import { recoverTranslationLeases } from './worker.js'
export const TRANSLATION_QUEUE_NAME = 'translation-text'
export interface TranslationConfig { redisUrl: string; prefix: string; concurrency: number; heartbeatMs: number; leaseMs: number; reconcileMs: number; retryBaseMs: number; maxAttempts: number }
function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) { const raw = env[key]; if (raw === undefined) return fallback; const value = Number(raw); if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid translation configuration: ${key}`); return value }
export function getTranslationConfig(env: NodeJS.ProcessEnv = process.env): TranslationConfig {
 const redisUrl = env.TRANSLATION_REDIS_URL ?? env.PROCESSING_REDIS_URL ?? 'redis://127.0.0.1:6386', url = new URL(redisUrl)
 if (!['redis:', 'rediss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.search || url.hash || !/^\/?\d*$/.test(url.pathname)) throw new Error('Translation Redis must be loopback')
 const prefix = env.TRANSLATION_QUEUE_PREFIX ?? 'capdub-phase4c'
 if (!/^[a-zA-Z0-9-]{1,80}$/.test(prefix)) throw new Error('Invalid translation queue prefix')
 const heartbeatMs = integer(env, 'TRANSLATION_HEARTBEAT_MS', 5000, 500, 60000), leaseMs = integer(env, 'TRANSLATION_LEASE_MS', 60000, 5000, 600000)
 if (leaseMs < heartbeatMs * 3) throw new Error('Translation lease must exceed three heartbeats')
 return { redisUrl, prefix, concurrency: integer(env, 'TRANSLATION_CONCURRENCY', 1, 1, 8), heartbeatMs, leaseMs, reconcileMs: integer(env, 'TRANSLATION_RECONCILE_MS', 5000, 500, 60000), retryBaseMs: integer(env, 'TRANSLATION_RETRY_BASE_MS', 5000, 100, 300000), maxAttempts: 3 }
}
export interface TranslationQueuePayload { runId: string; generation: number }
export function translationRedisConnection(config: TranslationConfig): ConnectionOptions { const u = new URL(config.redisUrl); return { host: u.hostname === '[::1]' ? '::1' : u.hostname, port: Number(u.port || 6379), username: u.username ? decodeURIComponent(u.username) : undefined, password: u.password ? decodeURIComponent(u.password) : undefined, db: Number(u.pathname.slice(1) || 0), maxRetriesPerRequest: null, connectTimeout: 3000, ...(u.protocol === 'rediss:' ? { tls: {} } : {}) } }
export function createTranslationQueue(config = getTranslationConfig()) { const queue = new Queue<TranslationQueuePayload>(TRANSLATION_QUEUE_NAME, { connection: { ...translationRedisConnection(config), maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1500 }, prefix: config.prefix, defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true } }); queue.on('error', () => {}); return queue }
export async function recoverStalledTranslations(config = getTranslationConfig()): Promise<number> { return recoverTranslationLeases(config) }
export async function dispatchTranslationOutbox(queue: Queue<TranslationQueuePayload>, config = getTranslationConfig()): Promise<number> {
 await recoverStalledTranslations(config)
 const { rows } = await pool.query<{ id: string; dispatch_generation: number }>(`SELECT r.id,r.dispatch_generation FROM translation_runs r JOIN translation_outbox o ON o.run_id=r.id AND o.generation=r.dispatch_generation WHERE r.state='queued' AND r.available_at<=now() AND o.available_at<=now() ORDER BY o.available_at,r.created_at LIMIT 50`)
 let count = 0
 for (const row of rows) {
  const jobId = `${row.id}-${row.dispatch_generation}`, existing = await queue.getJob(jobId)
  if (existing) { const state = await existing.getState(); if (state !== 'completed' && state !== 'failed') continue; await existing.remove() }
  await queue.add('translate', { runId: row.id, generation: row.dispatch_generation }, { jobId })
  await pool.query('UPDATE translation_outbox SET published_at=now(),dispatch_count=dispatch_count+1 WHERE run_id=$1 AND generation=$2', [row.id, row.dispatch_generation]); count++
 }
 return count
}
