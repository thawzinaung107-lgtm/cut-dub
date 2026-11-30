import { z } from 'zod'
import { MediaApiError } from './media'
import { translationRunStateSchema, TRANSLATION_ERROR_CODES, type TranslationCreate, type TranslationRun, type TranslationVersion, type TranslationSegment, type TranslationSegmentPage, type TranslationProviderPreview } from '../../shared/translation'

export type { TranslationCreate, TranslationRun, TranslationVersion, TranslationSegment, TranslationSegmentPage, TranslationProviderPreview } from '../../shared/translation'

const runSchema: z.ZodType<TranslationRun> = z.object({
  id: z.string(), projectId: z.string(), transcriptRunId: z.string(), sourceVersionId: z.string(),
  sourceLanguage: z.string(), targetLanguage: z.string(), state: translationRunStateSchema,
  progress: z.number(), batchCount: z.number().int(), completedBatches: z.number().int(), segmentCount: z.number().int(),
  providerId: z.string(), provider: z.string(), model: z.string(), protocol: z.string(),
  contractVersion: z.number().int(), adapterVersion: z.number().int(), promptVersion: z.number().int(),
  activeVersionId: z.string().nullable(), failure: z.object({ code: z.string(), retryable: z.boolean() }).nullable(),
  createdAt: z.string(), completedAt: z.string().nullable(),
})
const versionSchema: z.ZodType<TranslationVersion> = z.object({ id: z.string(), runId: z.string(), version: z.number().int(), provenance: z.enum(['provider', 'manual']), segmentCount: z.number().int(), createdAt: z.string(), createdBy: z.string().nullable(), checksum: z.string() })
const segmentSchema: z.ZodType<TranslationSegment> = z.object({ id: z.string(), versionId: z.string(), sourceSegmentId: z.string(), ordinal: z.number().int(), startUs: z.number().int(), endUs: z.number().int(), sourceText: z.string(), text: z.string(), provenance: z.enum(['provider', 'manual']) })
const pageSchema: z.ZodType<TranslationSegmentPage> = z.object({ version: z.number().int(), versionId: z.string(), segments: z.array(segmentSchema), page: z.number().int(), pageSize: z.number().int(), total: z.number().int(), hasMore: z.boolean() })
const previewSchema: z.ZodType<TranslationProviderPreview> = z.object({ providerId: z.string(), provider: z.string(), model: z.string(), protocol: z.string() })

async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, method = 'GET', body?: unknown, key?: string, text = false): Promise<T> {
  const headers = new Headers({ Accept: text ? 'text/plain, application/json;q=0.9' : 'application/json' })
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    headers.set('Idempotency-Key', key ?? crypto.randomUUID())
    const csrf = document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try { response = await fetch(path, { method, headers, credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch (cause) { if (signal.aborted) throw cause; throw new MediaApiError('NETWORK_ERROR') }
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    const error = z.object({ error: z.string() }).safeParse(payload)
    throw new MediaApiError(error.success ? error.data.error : 'REQUEST_FAILED', response.status)
  }
  const payload: unknown = text ? await response.text() : await response.json().catch(() => null)
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE', response.status)
  return parsed.data
}
const projectPath = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}/translations`
const runPath = (id: string) => `/api/v1/translations/${encodeURIComponent(id)}`
const runEnvelope = z.object({ run: runSchema })
const runsEnvelope = z.object({ runs: z.array(runSchema), hasMore: z.boolean() })
export const translationApi = {
  provider: (projectId: string, signal: AbortSignal) => request(`${projectPath(projectId)}/provider-preview`, z.object({ provider: previewSchema }), signal),
  start: (projectId: string, body: TranslationCreate, key: string, signal: AbortSignal) => request(projectPath(projectId), z.object({ run: runSchema, replayed: z.boolean().optional() }), signal, 'POST', body, key),
  list: async (projectId: string, signal: AbortSignal): Promise<{ runs: TranslationRun[] }> => {
    const runs: TranslationRun[] = []
    const seen = new Set<string>()
    for (let page = 1; ; page += 1) {
      const result = await request(`${projectPath(projectId)}?page=${page}&pageSize=50`, runsEnvelope, signal)
      for (const run of result.runs) if (!seen.has(run.id)) { seen.add(run.id); runs.push(run) }
      if (!result.hasMore) return { runs }
    }
  },
  get: (id: string, signal: AbortSignal) => request(runPath(id), runEnvelope, signal),
  retry: (id: string, signal: AbortSignal) => request(`${runPath(id)}/retry`, runEnvelope, signal, 'POST', {}),
  cancel: (id: string, signal: AbortSignal) => request(`${runPath(id)}/cancel`, runEnvelope, signal, 'POST', {}),
  versions: (id: string, signal: AbortSignal) => request(`${runPath(id)}/versions`, z.object({ versions: z.array(versionSchema) }), signal),
  segments: (id: string, version: number, page: number, signal: AbortSignal) => request(`${runPath(id)}/segments?version=${version}&page=${page}&pageSize=50`, pageSchema, signal),
  edit: (id: string, segmentId: string, text: string, expectedVersion: number, signal: AbortSignal) => request(`${runPath(id)}/segments/${encodeURIComponent(segmentId)}`, z.object({ version: versionSchema, segment: segmentSchema }), signal, 'PATCH', { text, expectedVersion }),
  export: (id: string, format: 'srt' | 'vtt', version: number, signal: AbortSignal) => request(`${runPath(id)}/export?format=${format}&version=${version}`, z.string(), signal, 'GET', undefined, undefined, true),
}
const knownErrors = new Set<string>([...TRANSLATION_ERROR_CODES, 'NETWORK_ERROR', 'INVALID_RESPONSE', 'REQUEST_FAILED'])
export function translationErrorCode(cause: unknown): string { return cause instanceof MediaApiError && knownErrors.has(cause.code) ? cause.code : 'REQUEST_FAILED' }
