import { z } from 'zod'
import { generatedArtifactSchema, processingInputSchema, processingJobSchema, processingManifestSchema, type GeneratedArtifact, type ProcessingInput, type ProcessingJob, type ProcessingManifest, type ProcessingType } from '../../shared/processing'
import { MediaApiError } from './media'

const envelope = z.object({ job: processingJobSchema })
const listing = z.object({ jobs: z.array(processingJobSchema), total: z.number().int().nonnegative(), page: z.number().int().positive(), pageSize: z.number().int().positive() })
const results = z.object({ job: processingJobSchema, result: z.record(z.string(), z.unknown()).nullable() })
export type { ProcessingType, ProcessingManifest, ProcessingInput }
export type ProcessingArtifact = GeneratedArtifact
export const mediaManifestSchema = processingManifestSchema
export type MediaManifest = ProcessingManifest
const artifacts = z.object({ job: processingJobSchema, artifacts: z.array(generatedArtifactSchema), total: z.number().int().nonnegative(), page: z.number().int().positive(), pageSize: z.number().int().positive() })
const signedArtifact = z.object({ url: z.string().url(), expiresAt: z.string() })
export type ProcessingList = z.infer<typeof listing>
export type ProcessingResults = z.infer<typeof results>

const pageSize = 100
const jobPath = (id: string) => `/api/v1/processing-jobs/${encodeURIComponent(id)}`
async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, body?: unknown, key?: string): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' })
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    headers.set('Idempotency-Key', key ?? crypto.randomUUID())
    const csrf = document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try { response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch (error) { if (signal.aborted) throw error; throw new MediaApiError('NETWORK_ERROR') }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(payload)
    throw new MediaApiError(error.success ? error.data.error : 'REQUEST_FAILED', response.status)
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE')
  return parsed.data
}
export const processingApi = {
  list: (projectId: string, signal: AbortSignal, page = 1) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/processing-jobs?page=${page}&pageSize=${pageSize}`, listing, signal),
  create: (projectId: string, assetId: string, signal: AbortSignal, key: string, type: ProcessingType = 'media_probe', config?: ProcessingInput) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/processing-jobs`, envelope, signal, { assetId, type, ...(config ? { config: processingInputSchema.parse(config) } : {}) }, key),
  get: (id: string, signal: AbortSignal) => request(jobPath(id), envelope, signal),
  results: (id: string, signal: AbortSignal) => request(`${jobPath(id)}/results`, results, signal),
  artifacts: (id: string, signal: AbortSignal, page = 1) => request(`${jobPath(id)}/artifacts?page=${page}&pageSize=${pageSize}`, artifacts, signal),
  artifactUrl: (jobId: string, artifactId: string, signal: AbortSignal) => request(`${jobPath(jobId)}/artifacts/${encodeURIComponent(artifactId)}/url`, signedArtifact, signal),
  cancel: (id: string, signal: AbortSignal) => request(`${jobPath(id)}/cancel`, envelope, signal, {}),
  retry: (id: string, signal: AbortSignal) => request(`${jobPath(id)}/retry`, envelope, signal, {}),
}
export type { ProcessingJob }
