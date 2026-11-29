import { z } from 'zod'
import { assetSchema, uploadSchema, usageSchema, mediaConfigSchema, mediaListSchema, signedMediaUrlSchema, type Asset } from '../../shared/media'

export class MediaApiError extends Error {
  constructor(public readonly code: string, public readonly status = 0) { super(code); this.name = 'MediaApiError' }
}

async function request<T>(path: string, schema: z.ZodType<T>, method = 'GET', body?: unknown, signal?: AbortSignal, key?: string): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' })
  if (method !== 'GET') {
    headers.set('Content-Type', 'application/json')
    headers.set('Idempotency-Key', key ?? crypto.randomUUID())
    const csrf = document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try { response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, credentials: 'include' }) }
  catch (error) { if (signal?.aborted) throw error; throw new MediaApiError('NETWORK_ERROR') }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const parsed = z.object({ error: z.string() }).safeParse(payload)
    throw new MediaApiError(parsed.success ? parsed.data.error : 'REQUEST_FAILED', response.status)
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE', response.status)
  return parsed.data
}
const base = '/api/v1/media'
const uploadPath = (id: string) => `${base}/uploads/${encodeURIComponent(id)}`
const assetEnvelope = z.object({ asset: assetSchema })
export const mediaApi = {
  config: (signal?: AbortSignal) => request(`${base}/config`, mediaConfigSchema, 'GET', undefined, signal),
  usage: (signal?: AbortSignal) => request(`${base}/usage`, usageSchema, 'GET', undefined, signal),
  list: (projectId: string, page = 1, signal?: AbortSignal) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/media?page=${page}&pageSize=20`, mediaListSchema, 'GET', undefined, signal),
  init: (projectId: string, body: { fileName: string; mimeType: string; size: number; checksum: string }, key: string, signal?: AbortSignal) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/media/uploads`, uploadSchema, 'POST', body, signal, key),
  getUpload: (id: string, signal?: AbortSignal) => request(uploadPath(id), uploadSchema, 'GET', undefined, signal),
  multipart: (id: string, signal?: AbortSignal) => request(`${uploadPath(id)}/multipart`, uploadSchema, 'POST', {}, signal),
  uploadUrl: (id: string, checksum: string, partNumber?: number, signal?: AbortSignal) => request(`${uploadPath(id)}/url`, signedMediaUrlSchema, 'POST', { checksum, ...(partNumber === undefined ? {} : { partNumber }) }, signal),
  acknowledge: (id: string, partNumber: number, etag: string, signal?: AbortSignal) => request(`${uploadPath(id)}/parts/${partNumber}`, uploadSchema, 'POST', { etag }, signal),
  complete: (id: string, signal?: AbortSignal) => request(`${uploadPath(id)}/complete`, assetEnvelope, 'POST', {}, signal),
  abort: (id: string, signal?: AbortSignal) => request(`${uploadPath(id)}/abort`, uploadSchema, 'POST', {}, signal),
  get: (id: string, signal?: AbortSignal) => request(`${base}/${encodeURIComponent(id)}`, assetEnvelope, 'GET', undefined, signal),
  url: (id: string, disposition: 'inline' | 'attachment' = 'inline', signal?: AbortSignal) => request(`${base}/${encodeURIComponent(id)}/url`, signedMediaUrlSchema, 'POST', { disposition }, signal),
  rename: (id: string, displayName: string, signal?: AbortSignal) => request(`${base}/${encodeURIComponent(id)}`, assetEnvelope, 'PATCH', { displayName }, signal),
  remove: (projectId: string, assetId: string, signal?: AbortSignal) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(assetId)}`, z.object({ removed: z.literal(true) }), 'DELETE', {}, signal),
  delete: (id: string, signal?: AbortSignal) => request(`${base}/${encodeURIComponent(id)}`, assetEnvelope, 'DELETE', {}, signal),
}

/** Only a server-completed, basic-signature-accepted original can be selected or previewed. */
export function isReadyAsset(asset: Asset): boolean {
  return asset.uploadStatus === 'complete' && asset.validationStatus === 'pending_validation' && !!asset.verifiedMime && !asset.deletedAt
}
export function mediaErrorCode(error: unknown): string { return error instanceof MediaApiError ? error.code : 'REQUEST_FAILED' }
export type { Asset, Upload, Usage, MediaConfig } from '../../shared/media'
