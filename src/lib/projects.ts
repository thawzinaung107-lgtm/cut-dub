import { z } from 'zod'
import {
  projectDetailSchema, projectListSchema, projectSchema, revisionListSchema,
  type ProjectType, type ProjectView, type SaveDraft,
} from '../../shared/projects'

export class ProjectApiError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code)
    this.name = 'ProjectApiError'
  }
}

export interface ProjectListOptions {
  view?: ProjectView
  search?: string
  type?: ProjectType
  status?: 'draft' | 'in_progress' | 'ready'
  sort?: 'updated' | 'created' | 'title' | 'opened'
  direction?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

type UpdateProject = { expectedRevision: number; title?: string; description?: string | null; status?: 'draft' | 'in_progress' | 'ready' }
type ProjectAction = 'duplicate' | 'archive' | 'unarchive' | 'delete' | 'restore'
const base = '/api/v1/projects'
const errorSchema = z.object({ error: z.string() })
const openedSchema = z.object({ project: projectSchema })

async function request<T>(path: string, schema: z.ZodType<T>, init: RequestInit = {}, key?: string): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.method && init.method !== 'GET') {
    headers.set('Content-Type', 'application/json')
    headers.set('Idempotency-Key', key ?? crypto.randomUUID())
    const csrf = document.cookie.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try {
    response = await fetch(path, { ...init, headers, credentials: 'include' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ProjectApiError('NETWORK_ERROR', 0)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ProjectApiError(response.ok ? 'INVALID_RESPONSE' : 'REQUEST_FAILED', response.status)
  }
  if (!response.ok) {
    const parsed = errorSchema.safeParse(payload)
    throw new ProjectApiError(parsed.success ? parsed.data.error : 'REQUEST_FAILED', response.status)
  }
  const result = schema.safeParse(payload)
  if (!result.success) throw new ProjectApiError('INVALID_RESPONSE', response.status)
  return result.data
}

function mutation(id: string, method: string, suffix: string, body: unknown, key?: string) {
  return request(`${base}/${encodeURIComponent(id)}${suffix}`, projectDetailSchema, { method, body: JSON.stringify(body) }, key)
}

export const projectsApi = {
  list: (options: ProjectListOptions = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    for (const [name, value] of Object.entries(options)) {
      if (value !== undefined && value !== '') query.set(name, String(value))
    }
    return request(`${base}?${query}`, projectListSchema, { signal })
  },
  get: (id: string) => request(`${base}/${encodeURIComponent(id)}`, projectDetailSchema),
  create: (body: { title: string; type: ProjectType; description?: string }, key?: string) => request(base, projectDetailSchema, { method: 'POST', body: JSON.stringify(body) }, key),
  update: (id: string, body: UpdateProject, key?: string) => mutation(id, 'PATCH', '', body, key),
  rename: (id: string, expectedRevision: number, title: string, key?: string) => mutation(id, 'PATCH', '', { expectedRevision, title }, key),
  duplicate: (id: string, expectedRevision: number, title?: string, key?: string) => mutation(id, 'POST', '/duplicate', { expectedRevision, ...(title === undefined ? {} : { title }) }, key),
  archive: (id: string, expectedRevision: number, key?: string) => mutation(id, 'POST', '/archive', { expectedRevision }, key),
  unarchive: (id: string, expectedRevision: number, key?: string) => mutation(id, 'POST', '/unarchive', { expectedRevision }, key),
  remove: (id: string, expectedRevision: number, key?: string) => mutation(id, 'DELETE', '', { expectedRevision }, key),
  restore: (id: string, expectedRevision: number, key?: string) => mutation(id, 'POST', '/restore', { expectedRevision }, key),
  getDraft: (id: string) => request(`${base}/${encodeURIComponent(id)}/draft`, projectDetailSchema),
  saveDraft: (id: string, body: SaveDraft, key?: string) => mutation(id, 'PUT', '/draft', body, key),
  revisions: (id: string) => request(`${base}/${encodeURIComponent(id)}/revisions`, revisionListSchema),
  restoreRevision: (id: string, revision: number, expectedRevision: number, key?: string) => mutation(id, 'POST', `/revisions/${revision}/restore`, { expectedRevision }, key),
  opened: (id: string, key?: string) => request(`${base}/${encodeURIComponent(id)}/opened`, openedSchema, { method: 'POST', body: '{}' }, key),
}

export type { ProjectAction }
