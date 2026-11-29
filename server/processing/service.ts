import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import type { ProcessingInput, ProcessingJob, ProcessingType, ProbeMetadata, GeneratedArtifact, ProcessingManifest } from '../../shared/processing.js'
import { getObjectStorage } from '../storage/index.js'
import { getProcessingConfig } from './config.js'

export type ProcessingOptions = ProcessingInput & { reuseAudioArtifactId?: string }
export class ProcessingError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 413 | 503, public readonly code: string) { super(code); this.name = 'ProcessingError' }
}
export interface JobRow {
  id: string; owner_id: string; project_id: string; asset_id: string; type: ProcessingType
  status: ProcessingJob['status']; progress: number; attempt_count: number; max_attempts: number; retryable: boolean
  error_code: string | null; output_metadata: Record<string, unknown> | null; dispatch_generation: number
  lease_token: string | null; lease_expires_at: Date | null; heartbeat_at: Date | null; available_at: Date
  created_at: Date; started_at: Date | null; completed_at: Date | null; cancel_requested_at: Date | null
  input_config: ProcessingOptions & { maxDurationSeconds: number }; queue_job_id: string | null
}
export function jobDto(row: JobRow): ProcessingJob {
  return { id: row.id, assetId: row.asset_id, projectId: row.project_id, type: row.type, status: row.status, progress: row.progress, attemptCount: row.attempt_count, maxAttempts: row.max_attempts, retryable: row.retryable, errorCode: row.error_code, outputMetadata: row.output_metadata, createdAt: row.created_at.toISOString(), startedAt: row.started_at?.toISOString() ?? null, completedAt: row.completed_at?.toISOString() ?? null, cancelRequestedAt: row.cancel_requested_at?.toISOString() ?? null }
}
export async function processingTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '500ms'")
    const value = await operation(client)
    await client.query('COMMIT')
    return value
  } catch (error) {
    await client.query('ROLLBACK')
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === '55P03' || code === '40P01') throw new ProcessingError(503, 'PROCESSING_BUSY')
    if (code === '23505') throw new ProcessingError(409, 'PROCESSING_ACTIVE_LIMIT')
    throw error
  } finally { client.release() }
}
export async function recordEvent(client: PoolClient, id: string, type: string, attempt: string | null = null) {
  await client.query('INSERT INTO processing_events(job_id,event_type,attempt_id) VALUES($1,$2,$3)', [id, type, attempt])
}
export async function enqueueOutbox(client: PoolClient, row: JobRow) {
  await client.query('INSERT INTO processing_outbox(job_id,generation,available_at) VALUES($1,$2,$3) ON CONFLICT(job_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL', [row.id, row.dispatch_generation, row.available_at])
}
async function project(client: PoolClient, ownerId: string, projectId: string, editable = false) {
  const { rows: [row] } = await client.query('SELECT * FROM projects WHERE id=$1 AND owner_id=$2 FOR UPDATE', [projectId, ownerId])
  if (!row) throw new ProcessingError(404, 'PROJECT_NOT_FOUND')
  if (editable && row.deleted_at) throw new ProcessingError(409, 'PROJECT_DELETED')
  if (editable && row.archived_at) throw new ProcessingError(409, 'PROJECT_ARCHIVED')
}
async function owned(client: PoolClient, ownerId: string, id: string, lock = false): Promise<JobRow> {
  const { rows: [row] } = await client.query<JobRow>(`SELECT j.* FROM processing_jobs j JOIN projects p ON p.id=j.project_id AND p.owner_id=j.owner_id AND p.deleted_at IS NULL JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=j.asset_id JOIN media_assets a ON a.id=j.asset_id AND a.owner_id=j.owner_id AND a.deleted_at IS NULL WHERE j.id=$1 AND j.owner_id=$2 ${lock ? 'FOR UPDATE OF j' : ''}`, [id, ownerId])
  if (!row) throw new ProcessingError(404, 'PROCESSING_NOT_FOUND')
  return row
}
async function eligibleAsset(client: PoolClient, ownerId: string, projectId: string, assetId: string, type: ProcessingType) {
  const { rows: [asset] } = await client.query('SELECT a.* FROM media_assets a JOIN project_media pm ON pm.asset_id=a.id WHERE a.id=$1 AND a.owner_id=$2 AND pm.project_id=$3 FOR UPDATE OF a', [assetId, ownerId, projectId])
  if (!asset || asset.deleted_at) throw new ProcessingError(404, 'MEDIA_NOT_FOUND')
  if (asset.upload_status !== 'complete' || !asset.final_etag || asset.validation_status !== 'pending_validation') throw new ProcessingError(409, 'MEDIA_NOT_READY')
  if (asset.media_type !== 'video' && asset.media_type !== 'audio') throw new ProcessingError(409, 'PROCESSING_MEDIA_UNSUPPORTED')
  if (type !== 'media_probe' && type !== 'audio_extract' && type !== 'waveform_generate' && asset.media_type !== 'video') throw new ProcessingError(409, 'PROCESSING_VIDEO_REQUIRED')
  const config = getProcessingConfig(), size = Number(asset.size)
  if (size > config.maxInputBytes) throw new ProcessingError(413, 'PROCESSING_INPUT_TOO_LARGE')
  if (size > config.tempQuotaBytes) throw new ProcessingError(503, 'WORKSPACE_QUOTA_EXCEEDED')
  try {
    const space = await statfs(config.workspaceRoot)
    if (space.bavail * space.bsize < size + config.minFreeBytes) throw new ProcessingError(503, 'WORKSPACE_DISK_LOW')
  } catch (error) {
    if (error instanceof ProcessingError) throw error
    throw new ProcessingError(503, 'WORKSPACE_UNAVAILABLE')
  }
  if (type !== 'media_probe' && (!asset.codec_metadata?.probe || !Number.isFinite(asset.codec_metadata.probe.duration) || asset.codec_metadata.probe.duration <= 0 || asset.codec_metadata.probe.duration > config.maxDurationSeconds)) throw new ProcessingError(409, 'PROCESSING_PROBE_REQUIRED')
  if ((type === 'audio_extract' || type === 'waveform_generate') && !asset.codec_metadata?.probe?.audioCodec) throw new ProcessingError(409, 'PROCESSING_AUDIO_REQUIRED')
  if (type !== 'media_probe' && type !== 'audio_extract' && type !== 'waveform_generate' && !asset.codec_metadata?.probe?.videoCodec) throw new ProcessingError(409, 'PROCESSING_VIDEO_REQUIRED')
  return asset
}
export async function createJob(ownerId: string, projectId: string, assetId: string, idempotencyKey: string, type: ProcessingType = 'media_probe', input: ProcessingInput = {}, reuseAudioArtifactId?: string) {
  return processingTransaction(async (client) => {
    await project(client, ownerId, projectId, true)
    // The owner lock serializes cross-project submissions and retries, including idempotent races.
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
    const { rows: [previous] } = await client.query<JobRow>('SELECT * FROM processing_jobs WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, idempotencyKey])
    if (previous) {
      const { maxDurationSeconds, reuseAudioArtifactId: previousReuse, ...previousInput } = previous.input_config as ProcessingOptions & { maxDurationSeconds: number }
      void previousReuse
      void maxDurationSeconds
      if (previous.project_id !== projectId || previous.asset_id !== assetId || previous.type !== type || JSON.stringify(Object.entries(previousInput).sort()) !== JSON.stringify(Object.entries(input).sort()) || (previous.input_config.reuseAudioArtifactId ?? null) !== (reuseAudioArtifactId ?? null)) throw new ProcessingError(409, 'IDEMPOTENCY_CONFLICT')
      return { job: jobDto(previous) }
    }
    const asset = await eligibleAsset(client, ownerId, projectId, assetId, type)
    const config = getProcessingConfig(), duration = Number(asset.codec_metadata?.probe?.duration ?? 0)
    if (type === 'media_probe' && Object.keys(input).length) throw new ProcessingError(400, 'INVALID_PROCESSING_REQUEST')
    if (input.timeUs !== undefined && (type !== 'thumbnail_generate' || input.timeUs >= Math.round(duration * 1e6))) throw new ProcessingError(400, 'PROCESSING_TIME_OUT_OF_RANGE')
    if (input.frameCount !== undefined && type !== 'keyframe_extract') throw new ProcessingError(400, 'INVALID_PROCESSING_REQUEST')
    if (reuseAudioArtifactId !== undefined && (type !== 'waveform_generate' || !/^[0-9a-f-]{36}$/.test(reuseAudioArtifactId))) throw new ProcessingError(400, 'INVALID_PROCESSING_REQUEST')
    if (input.audioStreamIndex !== undefined && type !== 'audio_extract' && type !== 'waveform_generate' && type !== 'proxy_generate') throw new ProcessingError(400, 'INVALID_PROCESSING_REQUEST')
    if (input.audioStreamIndex !== undefined && !asset.codec_metadata?.probe?.streams?.some((stream: { index: number; type: string }) => stream.type === 'audio' && stream.index === input.audioStreamIndex)) throw new ProcessingError(400, 'PROCESSING_AUDIO_STREAM_INVALID')
    const estimate = type === 'media_probe' || type === 'scene_detect' || type === 'waveform_generate' ? 0 : type === 'audio_extract' ? Math.ceil(duration * 32000 + 65536) : type === 'proxy_generate' ? Math.min(config.tempQuotaBytes - Number(asset.size), Math.max(1024 * 1024, Math.ceil(Number(asset.size) * 1.5) + 65536)) : (type === 'thumbnail_generate' ? 1 : (input.frameCount ?? 12)) * 1024 * 1024
    if (estimate < 0 || estimate > config.tempQuotaBytes - Number(asset.size)) throw new ProcessingError(503, 'WORKSPACE_QUOTA_EXCEEDED')
    if (estimate) {
      const { rows: [account] } = await client.query<{ used_bytes: string; reserved_bytes: string; quota_bytes: string }>('SELECT * FROM media_accounts WHERE owner_id=$1 FOR UPDATE', [ownerId])
      if (!account || BigInt(account.used_bytes) + BigInt(account.reserved_bytes) + BigInt(estimate) > BigInt(account.quota_bytes)) throw new ProcessingError(409, 'MEDIA_QUOTA_EXCEEDED')
      await client.query('UPDATE media_accounts SET reserved_bytes=reserved_bytes+$2 WHERE owner_id=$1', [ownerId, estimate])
    }
    const { rows: [row] } = await client.query<JobRow>('INSERT INTO processing_jobs(id,owner_id,project_id,asset_id,idempotency_key,type,max_attempts,input_config) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [randomUUID(), ownerId, projectId, assetId, idempotencyKey, type, config.maxAttempts, JSON.stringify({ ...input, ...(reuseAudioArtifactId ? { reuseAudioArtifactId } : {}), maxDurationSeconds: config.maxDurationSeconds })])
    if (type !== 'media_probe') await client.query("INSERT INTO processing_generation_reservations(job_id,owner_id,bytes,status) VALUES($1,$2,$3,'reserved')", [row.id, ownerId, estimate])
    await enqueueOutbox(client, row)
    await recordEvent(client, row.id, 'created')
    return { job: jobDto(row) }
  })
}
export async function listJobs(ownerId: string, projectId: string, page: number, pageSize: number) {
  return processingTransaction(async (client) => {
    await project(client, ownerId, projectId)
    const { rows } = await client.query<JobRow>('SELECT j.* FROM processing_jobs j JOIN project_media pm ON pm.project_id=j.project_id AND pm.asset_id=j.asset_id JOIN media_assets a ON a.id=j.asset_id AND a.owner_id=j.owner_id AND a.deleted_at IS NULL WHERE j.owner_id=$1 AND j.project_id=$2 ORDER BY j.created_at DESC,j.id DESC LIMIT $3 OFFSET $4', [ownerId, projectId, pageSize, (page - 1) * pageSize])
    const { rows: [total] } = await client.query('SELECT count(*)::integer AS count FROM processing_jobs j JOIN project_media pm ON pm.project_id=j.project_id AND pm.asset_id=j.asset_id JOIN media_assets a ON a.id=j.asset_id AND a.owner_id=j.owner_id AND a.deleted_at IS NULL WHERE j.owner_id=$1 AND j.project_id=$2', [ownerId, projectId])
    return { jobs: rows.map(jobDto), total: total.count as number, page, pageSize }
  })
}
export async function getJob(ownerId: string, id: string) {
  return processingTransaction(async (client) => ({ job: jobDto(await owned(client, ownerId, id)) }))
}
export async function getResults(ownerId: string, id: string) {
  return processingTransaction(async (client) => {
    const row = await owned(client, ownerId, id)
    if (row.status !== 'completed') return { job: jobDto(row), result: null }
    if (row.type === 'media_probe') {
      const { rows: [artifact] } = await client.query<{ metadata: ProbeMetadata }>("SELECT metadata FROM processing_artifacts WHERE job_id=$1 AND kind='probe_metadata'", [id])
      return { job: jobDto(row), result: artifact?.metadata ?? null }
    }
    const { rows: [analysis] } = await client.query<{ manifest: ProcessingManifest }>('SELECT manifest FROM processing_analyses WHERE job_id=$1', [id])
    return { job: jobDto(row), result: analysis?.manifest ?? null }
  })
}
interface ArtifactRow { id: string; kind: GeneratedArtifact['kind']; ordinal: number; mime_type: GeneratedArtifact['mimeType']; size_bytes: string; checksum: string; metadata: Record<string, unknown>; object_key: string }
export function artifactDto(row: ArtifactRow): GeneratedArtifact { return { id: row.id, kind: row.kind, ordinal: row.ordinal, mimeType: row.mime_type, size: Number(row.size_bytes), checksum: row.checksum, metadata: row.metadata } }
export async function listArtifacts(ownerId: string, id: string, page = 1, pageSize = 100) {
  return processingTransaction(async (client) => {
    const job = await owned(client, ownerId, id)
    const { rows } = await client.query<ArtifactRow>("SELECT id,kind,ordinal,mime_type,size_bytes,checksum,metadata,object_key FROM processing_generated_artifacts WHERE job_id=$1 AND status='ready' ORDER BY kind,ordinal,id LIMIT $2 OFFSET $3", [id, pageSize, (page - 1) * pageSize])
    const { rows: [count] } = await client.query<{ total: number }>("SELECT count(*)::integer AS total FROM processing_generated_artifacts WHERE job_id=$1 AND status='ready'", [id])
    return { job: jobDto(job), artifacts: job.status === 'completed' ? rows.map(artifactDto) : [], total: job.status === 'completed' ? count.total : 0, page, pageSize }
  })
}
export async function artifactUrl(ownerId: string, id: string, artifactId: string) {
  const { rows: [artifact] } = await pool.query<ArtifactRow>("SELECT g.* FROM processing_generated_artifacts g JOIN processing_jobs j ON j.id=g.job_id JOIN projects p ON p.id=j.project_id JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=j.asset_id JOIN media_assets a ON a.id=j.asset_id WHERE g.id=$1 AND j.id=$2 AND j.owner_id=$3 AND p.owner_id=$3 AND p.deleted_at IS NULL AND a.owner_id=$3 AND a.deleted_at IS NULL AND j.status='completed' AND g.status='ready'", [artifactId, id, ownerId])
  if (!artifact) throw new ProcessingError(404, 'PROCESSING_ARTIFACT_NOT_FOUND')
  const provider = getObjectStorage()
  if (!provider) throw new ProcessingError(503, 'STORAGE_UNAVAILABLE')
  return provider.signGet({ key: artifact.object_key, mimeType: artifact.mime_type, disposition: 'inline' })
}
export async function settleReservation(client: PoolClient, jobId: string, actual: number | null) {
  const { rows: [reserve] } = await client.query<{ owner_id: string; bytes: string; status: string }>('SELECT * FROM processing_generation_reservations WHERE job_id=$1 FOR UPDATE', [jobId])
  if (!reserve || reserve.status !== 'reserved') return
  if (reserve.bytes === '0' && (actual === null || actual === 0)) {
    await client.query('UPDATE processing_generation_reservations SET status=$2,actual_bytes=0,updated_at=now() WHERE job_id=$1', [jobId, actual === null ? 'released' : 'settled'])
    return
  }
  const { rows: [account] } = await client.query<{ used_bytes: string; reserved_bytes: string; quota_bytes: string }>('SELECT * FROM media_accounts WHERE owner_id=$1 FOR UPDATE', [reserve.owner_id])
  if (!account) throw new ProcessingError(503, 'MEDIA_ACCOUNT_UNAVAILABLE')
  if (actual !== null && (actual > Number(reserve.bytes) || BigInt(account.used_bytes) + BigInt(account.reserved_bytes) - BigInt(reserve.bytes) + BigInt(actual) > BigInt(account.quota_bytes))) throw new ProcessingError(409, 'MEDIA_QUOTA_EXCEEDED')
  await client.query('UPDATE media_accounts SET reserved_bytes=reserved_bytes-$2,used_bytes=used_bytes+$3 WHERE owner_id=$1', [reserve.owner_id, reserve.bytes, actual ?? 0])
  await client.query('UPDATE processing_generation_reservations SET status=$2,actual_bytes=$3,updated_at=now() WHERE job_id=$1', [jobId, actual === null ? 'released' : 'settled', actual ?? 0])
}
export async function cancelJob(ownerId: string, id: string) {
  return processingTransaction(async (client) => {
    const row = await owned(client, ownerId, id, true)
    if (row.status === 'queued' || row.status === 'running') {
      const queued = row.status === 'queued'
      const { rows: [updated] } = await client.query<JobRow>(`UPDATE processing_jobs SET status=$2,cancel_requested_at=now(),completed_at=${queued ? 'now()' : 'NULL'},retryable=false WHERE id=$1 RETURNING *`, [id, queued ? 'cancelled' : 'cancelling'])
      if (queued) await settleReservation(client, id, null)
      if (queued) await client.query('DELETE FROM processing_outbox WHERE job_id=$1', [id])
      await recordEvent(client, id, queued ? 'cancelled' : 'cancel_requested', row.lease_token)
      return { job: jobDto(updated) }
    }
    return { job: jobDto(row) }
  })
}
export async function retryJob(ownerId: string, id: string) {
  return processingTransaction(async (client) => {
    const identity = await owned(client, ownerId, id)
    await project(client, ownerId, identity.project_id, true)
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
    const row = await owned(client, ownerId, id, true)
    if (row.status !== 'failed' || !row.retryable) throw new ProcessingError(409, 'PROCESSING_NOT_RETRYABLE')
    await eligibleAsset(client, ownerId, row.project_id, row.asset_id, row.type)
    if (row.type !== 'media_probe') {
      const { rows: [reservation] } = await client.query<{ status: string; bytes: string }>('SELECT status,bytes FROM processing_generation_reservations WHERE job_id=$1 FOR UPDATE', [id])
      if (!reservation || reservation.status === 'settled') throw new ProcessingError(409, 'PROCESSING_NOT_RETRYABLE')
      if (reservation.status === 'released') {
        if (reservation.bytes !== '0') {
          const { rows: [account] } = await client.query<{ used_bytes: string; reserved_bytes: string; quota_bytes: string }>('SELECT * FROM media_accounts WHERE owner_id=$1 FOR UPDATE', [ownerId])
          if (!account || BigInt(account.used_bytes) + BigInt(account.reserved_bytes) + BigInt(reservation.bytes) > BigInt(account.quota_bytes)) throw new ProcessingError(409, 'MEDIA_QUOTA_EXCEEDED')
          await client.query('UPDATE media_accounts SET reserved_bytes=reserved_bytes+$2 WHERE owner_id=$1', [ownerId, reservation.bytes])
        }
        await client.query("UPDATE processing_generation_reservations SET status='reserved',updated_at=now() WHERE job_id=$1", [id])
      }
    }
    const { rows: [updated] } = await client.query<JobRow>("UPDATE processing_jobs SET status='queued',progress=0,max_attempts=max_attempts+$2,error_code=NULL,retryable=false,completed_at=NULL,cancel_requested_at=NULL,available_at=now(),dispatch_generation=dispatch_generation+1 WHERE id=$1 RETURNING *", [id, getProcessingConfig().maxAttempts])
    await enqueueOutbox(client, updated)
    await recordEvent(client, id, 'retry_requested')
    return { job: jobDto(updated) }
  })
}
