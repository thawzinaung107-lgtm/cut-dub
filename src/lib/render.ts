import { z } from 'zod'
import { compositionSchema, type CompositionDocument } from '../../shared/composition'
import { MediaApiError } from './media'
const revision = z.object({ revision: z.number().int().positive(), document: compositionSchema, createdAt: z.string() })
const job = z.object({ id: z.string().uuid(), projectId: z.string().uuid(), revision: z.number(), state: z.enum(['queued','rendering','completed','failed','cancelled']), progress: z.number(), error: z.string().nullable(), attemptCount: z.number(), createdAt: z.string(), completedAt: z.string().nullable(), manifest: z.record(z.string(),z.unknown()).nullable() })
async function request<T>(url: string, schema: z.ZodType<T>, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers = new Headers({ 'Accept':'application/json' })
  if (body !== undefined) {
    headers.set('Content-Type','application/json')
    const csrf = document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('capdub_csrf='))?.slice(12)
    if (csrf) headers.set('X-CSRF-Token',csrf)
  }
  const response = await fetch(url, { method, headers, credentials:'include', signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000), body: body === undefined ? undefined : JSON.stringify(body) })
  const payload: unknown = await response.json()
  if (!response.ok) { const error = z.object({error:z.string()}).safeParse(payload); throw new MediaApiError(error.success ? error.data.error : 'REQUEST_FAILED',response.status) }
  return schema.parse(payload)
}
const project = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}`
export const renderApi = {
  get: (id: string, signal?: AbortSignal) => request(`${project(id)}/composition`,z.object({composition:revision.nullable()}),'GET',undefined,signal),
  save: (id: string, expectedRevision: number, document: CompositionDocument) => request(`${project(id)}/composition`,z.object({composition:revision}),'PUT',{expectedRevision,document}),
  preview: (id: string, rev: number, signal?: AbortSignal) => request(`${project(id)}/composition/preview?revision=${rev}`,z.object({document:compositionSchema,urls:z.record(z.string(),z.string().url()),expiresAt:z.string()}),'GET',undefined,signal),
  list: (id: string, signal?: AbortSignal) => request(`${project(id)}/renders`,z.object({renders:z.array(job)}),'GET',undefined,signal),
  start: (id: string, revision: number) => request(`${project(id)}/renders`,z.object({render:job}),'POST',{revision}),
  action: (id: string, action: 'cancel'|'retry') => request(`/api/v1/renders/${encodeURIComponent(id)}/${action}`,z.object({render:job}),'POST',{}),
  download: (id: string) => request(`/api/v1/renders/${encodeURIComponent(id)}/download`,z.object({url:z.string().url(),expiresAt:z.string()})),
}
