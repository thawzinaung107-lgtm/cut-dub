import { z } from 'zod'
import {
  pipelineCatalogueSchema, pipelineDetailSchema, pipelineEnvelopeSchema, pipelineHistorySchema, pipelineListSchema,
  pipelineManifestEnvelopeSchema, pipelinePresetSchema, type PipelinePreset,
} from '../../shared/pipeline'
import { MediaApiError } from './media'

export type { AnalysisManifest, PipelineDetailDto, PipelinePreset, PipelineRunDto, PipelineStageDto } from '../../shared/pipeline'

const cancelResult = z.object({ run: pipelineDetailSchema })
const retryResult = z.object({ run: pipelineDetailSchema, retried: z.array(z.string()) })
const createResult = pipelineEnvelopeSchema.extend({ reused: z.boolean() })

function csrfToken(): string | null {
  return document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length) ?? null
}
async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, body?: unknown, key?: string): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' })
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    headers.set('Idempotency-Key', key ?? crypto.randomUUID())
    const csrf = csrfToken()
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try { response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), body: body === undefined ? undefined : JSON.stringify(body) }) }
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
const runPath = (id: string) => `/api/v1/pipelines/${encodeURIComponent(id)}`
export const pipelineApi = {
  catalogue: (signal: AbortSignal) => request('/api/v1/pipelines/catalogue', pipelineCatalogueSchema, signal),
  create: (projectId: string, assetId: string, preset: PipelinePreset, signal: AbortSignal, key: string, config?: Record<string, number>) =>
    request(`/api/v1/projects/${encodeURIComponent(projectId)}/pipelines`, createResult, signal, { assetId, preset, ...(config ? { config } : {}) }, key),
  list: (scope: { projectId?: string }, state: 'active' | 'terminal' | 'all', page: number, signal: AbortSignal) =>
    request(`${scope.projectId ? `/api/v1/projects/${encodeURIComponent(scope.projectId)}/pipelines` : '/api/v1/pipelines'}?scope=${scope.projectId ? 'project' : 'account'}&state=${state}&page=${page}&pageSize=10`, pipelineListSchema, signal),
  get: (id: string, signal: AbortSignal) => request(runPath(id), pipelineDetailSchema, signal),
  history: (id: string, signal: AbortSignal) => request(`${runPath(id)}/history`, pipelineHistorySchema, signal),
  manifest: (id: string, signal: AbortSignal) => request(`${runPath(id)}/manifest`, pipelineManifestEnvelopeSchema, signal),
  cancel: (id: string, signal: AbortSignal) => request(`${runPath(id)}/cancel`, cancelResult, signal, {}),
  retry: (id: string, signal: AbortSignal, stage?: string) => request(`${runPath(id)}/retry`, retryResult, signal, stage ? { stage } : {}),
  resume: (id: string, signal: AbortSignal) => request(`${runPath(id)}/resume`, retryResult, signal, {}),
}
export const pipelinePresets = pipelinePresetSchema.options
export const ACTIVE_STATES: readonly string[] = ['queued', 'running', 'cancelling']
export const pipelineActive = (state: string) => ACTIVE_STATES.includes(state)
export const TERMINAL_STATES: readonly string[] = ['completed', 'completed_with_warnings', 'failed', 'cancelled']
