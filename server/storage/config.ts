import 'dotenv/config'

const MiB = 1024 * 1024
const GiB = 1024 * MiB

export const mediaLimits = Object.freeze({
  limits: Object.freeze({ video: 2 * GiB, image: 20 * MiB, audio: 200 * MiB }),
  quotaBytes: 5 * GiB,
  multipartThreshold: 64 * MiB,
  partSize: 16 * MiB,
  partConcurrency: 2,
  maxActiveUploads: 2,
  urlExpiresSeconds: 300,
  sessionExpiresHours: 24,
})

export type MediaLimits = { limits: { video: number; image: number; audio: number }; quotaBytes: number; multipartThreshold: number; partSize: number; partConcurrency: number; maxActiveUploads: number; urlExpiresSeconds: number; sessionExpiresHours: number }

type Environment = NodeJS.ProcessEnv
function integer(env: Environment, name: string, fallback: number, min: number, max: number): number {
  if (env[name] === undefined) return fallback
  const value = Number(env[name])
  if (!/^\d+$/.test(env[name]!) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid storage configuration: ${name}`)
  return value
}

export function getMediaLimits(env: Environment = process.env): MediaLimits {
  const result = {
    limits: {
      video: integer(env, 'MEDIA_VIDEO_MAX_BYTES', mediaLimits.limits.video, 1, 5 * GiB),
      image: integer(env, 'MEDIA_IMAGE_MAX_BYTES', mediaLimits.limits.image, 1, GiB),
      audio: integer(env, 'MEDIA_AUDIO_MAX_BYTES', mediaLimits.limits.audio, 1, GiB),
    },
    quotaBytes: integer(env, 'MEDIA_QUOTA_BYTES', mediaLimits.quotaBytes, 1, Number.MAX_SAFE_INTEGER),
    multipartThreshold: integer(env, 'MEDIA_MULTIPART_THRESHOLD_BYTES', mediaLimits.multipartThreshold, 5 * MiB, 5 * GiB),
    partSize: integer(env, 'MEDIA_PART_SIZE_BYTES', mediaLimits.partSize, 5 * MiB, 512 * MiB),
    partConcurrency: integer(env, 'MEDIA_PART_CONCURRENCY', mediaLimits.partConcurrency, 1, 8),
    maxActiveUploads: integer(env, 'MEDIA_MAX_ACTIVE_UPLOADS', mediaLimits.maxActiveUploads, 1, 16),
    urlExpiresSeconds: integer(env, 'MEDIA_URL_EXPIRES_SECONDS', mediaLimits.urlExpiresSeconds, 1, 900),
    sessionExpiresHours: integer(env, 'MEDIA_SESSION_EXPIRES_HOURS', mediaLimits.sessionExpiresHours, 1, 168),
  }
  if (Math.ceil(Math.max(...Object.values(result.limits)) / result.partSize) > 10000) throw new Error('Invalid storage configuration: multipart part count exceeds provider limit')
  return result
}

export interface StorageConfig {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle: boolean
  urlExpiresSeconds: number
  requestTimeoutMs: number
  streamTimeoutMs: number
  listPageSize: number
}

export function getStorageConfig(env: Environment = process.env): StorageConfig | null {
  const names = ['STORAGE_ENDPOINT', 'STORAGE_BUCKET', 'STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY'] as const
  if (names.every((name) => !env[name])) return null
  for (const name of names) if (!env[name]) throw new Error(`Invalid storage configuration: ${name}`)
  let endpoint: URL
  try { endpoint = new URL(env.STORAGE_ENDPOINT!) } catch { throw new Error('Invalid storage configuration: STORAGE_ENDPOINT') }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('Invalid storage configuration: STORAGE_ENDPOINT')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
  if (endpoint.protocol !== 'https:' && !loopback) throw new Error('Storage requires HTTPS outside loopback')
  if (env.NODE_ENV === 'production' && loopback) throw new Error('Production storage must use an isolated HTTPS origin')
  if (env.FRONTEND_ORIGIN && endpoint.origin === new URL(env.FRONTEND_ORIGIN).origin) throw new Error('Storage must use an isolated origin')
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.STORAGE_BUCKET!)) throw new Error('Invalid storage configuration: STORAGE_BUCKET')
  if (env.STORAGE_FORCE_PATH_STYLE !== undefined && !['true', 'false'].includes(env.STORAGE_FORCE_PATH_STYLE)) throw new Error('Invalid storage configuration: STORAGE_FORCE_PATH_STYLE')
  return {
    endpoint: endpoint.origin,
    region: env.STORAGE_REGION || 'us-east-1',
    bucket: env.STORAGE_BUCKET!,
    accessKeyId: env.STORAGE_ACCESS_KEY_ID!,
    secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY!,
    forcePathStyle: env.STORAGE_FORCE_PATH_STYLE !== 'false',
    urlExpiresSeconds: getMediaLimits(env).urlExpiresSeconds,
    requestTimeoutMs: integer(env, 'STORAGE_REQUEST_TIMEOUT_MS', 30000, 1000, 120000),
    streamTimeoutMs: integer(env, 'STORAGE_STREAM_TIMEOUT_MS', 600000, 1000, 3600000),
    listPageSize: integer(env, 'STORAGE_LIST_PAGE_SIZE', 1000, 1, 1000),
  }
}

export function assertLocalTestStorage(config: StorageConfig, env: Environment = process.env): void {
  if (env.NODE_ENV !== 'test' || !config.bucket.endsWith('-test') || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.endpoint).hostname)) {
    throw new Error('Storage management/tests require NODE_ENV=test, a loopback endpoint, and an explicit bucket ending in -test')
  }
}
