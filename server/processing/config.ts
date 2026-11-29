import 'dotenv/config'
import { isAbsolute } from 'node:path'

const MiB = 1024 * 1024
function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) {
  const raw = env[key]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid processing configuration: ${key}`)
  return value
}
export interface ProcessingConfig {
  redisUrl: string; prefix: string; workspaceRoot: string; heartbeatMs: number; leaseMs: number
  reconcileMs: number; timeoutMs: number; killGraceMs: number; retryBaseMs: number; maxAttempts: number
  maxInputBytes: number; tempQuotaBytes: number; minFreeBytes: number; maxOutputBytes: number; maxDurationSeconds: number
  sourceCacheBytes: number; sourceCacheTtlMs: number
  sandbox: string; ffprobe: string
}
export function getProcessingConfig(env: NodeJS.ProcessEnv = process.env): ProcessingConfig {
  const redisUrl = env.PROCESSING_REDIS_URL ?? 'redis://127.0.0.1:6386'
  const url = new URL(redisUrl)
  if (!['redis:', 'rediss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.search || url.hash) throw new Error('Processing Redis must be loopback')
  const prefix = env.PROCESSING_QUEUE_PREFIX ?? 'capdub-phase3a'
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(prefix)) throw new Error('Invalid processing queue prefix')
  const workspaceRoot = env.PROCESSING_WORKSPACE_ROOT ?? '/var/lib/capdub-phase3a/work'
  if (!isAbsolute(workspaceRoot) || workspaceRoot === '/' || workspaceRoot.includes('\0')) throw new Error('Invalid processing workspace')
  const heartbeatMs = integer(env, 'PROCESSING_HEARTBEAT_MS', 2000, 100, 10000)
  const leaseMs = integer(env, 'PROCESSING_LEASE_MS', 15000, 1000, 120000)
  if (leaseMs < heartbeatMs * 3) throw new Error('Processing lease must exceed three heartbeats')
  return {
    redisUrl, prefix, workspaceRoot, heartbeatMs, leaseMs,
    reconcileMs: integer(env, 'PROCESSING_RECONCILE_MS', 3000, 250, 60000),
    timeoutMs: integer(env, 'PROCESSING_TIMEOUT_MS', 120000, 100, 600000),
    killGraceMs: integer(env, 'PROCESSING_KILL_GRACE_MS', 500, 50, 5000),
    retryBaseMs: integer(env, 'PROCESSING_RETRY_BASE_MS', 2000, 50, 60000),
    maxAttempts: 3,
    maxInputBytes: integer(env, 'PROCESSING_MAX_INPUT_BYTES', 2 * 1024 * MiB, 1, 5 * 1024 * MiB),
    tempQuotaBytes: integer(env, 'PROCESSING_TEMP_QUOTA_BYTES', 3 * 1024 * MiB, MiB, 10 * 1024 * MiB),
    minFreeBytes: integer(env, 'PROCESSING_MIN_FREE_BYTES', 5 * 1024 * MiB, 0, 10 * 1024 * MiB),
    maxOutputBytes: integer(env, 'PROCESSING_MAX_OUTPUT_BYTES', MiB, 1024, 4 * MiB),
    maxDurationSeconds: integer(env, 'PROCESSING_MAX_DURATION_SECONDS', 7200, 1, 7200),
    sourceCacheBytes: integer(env, 'PROCESSING_SOURCE_CACHE_BYTES', 2 * 1024 * MiB, MiB, 3 * 1024 * MiB),
    sourceCacheTtlMs: integer(env, 'PROCESSING_SOURCE_CACHE_TTL_MS', 120000, 1000, 3600000),
    sandbox: '/usr/local/libexec/capdub-phase3a-bwrap',
    ffprobe: '/usr/bin/ffprobe',
  }
}
