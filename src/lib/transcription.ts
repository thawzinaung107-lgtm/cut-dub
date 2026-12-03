import { z } from 'zod'
import { MediaApiError } from './media'

export const TRANSCRIPTION_RUN_STATES = ['queued', 'preparing_audio', 'transcribing', 'merging', 'validating', 'completed', 'completed_with_warnings', 'failed', 'cancelling', 'cancelled', 'outcome_unknown'] as const
export type TranscriptionState = (typeof TRANSCRIPTION_RUN_STATES)[number]
export type TranscriptExportFormat = 'srt' | 'vtt' | 'txt' | 'json'
export interface TranscriptEdit { text?: string; startUs?: number; endUs?: number; expectedRevision?: number }
const runStateSchema = z.enum(TRANSCRIPTION_RUN_STATES)
const failureSchema = z.object({ code: z.string(), retryable: z.boolean() }).nullable()
const runSchema = z.object({ id: z.string(), projectId: z.string(), sourceAssetId: z.string(), manifestRunId: z.string(), audioArtifactId: z.string(), selectedAudioStreamIndex: z.number().int().nullable(), contractVersion: z.number().int(), outputSchemaVersion: z.number().int(), language: z.string().nullable(), state: runStateSchema, progress: z.number(), chunkCount: z.number().int(), completedChunks: z.number().int(), failedChunks: z.number().int(), currentChunk: z.number().int().nullable(), attemptCount: z.number().int(), maxAttempts: z.number().int(), cancelRequestedAt: z.string().nullable(), failure: failureSchema, activeVersionId: z.string().nullable(), createdAt: z.string(), startedAt: z.string().nullable(), completedAt: z.string().nullable() }).passthrough()
const chunkSchema = z.object({ id: z.string(), ordinal: z.number().int(), state: z.string(), attemptCount: z.number().int(), maxAttempts: z.number().int(), sourceStartUs: z.number(), sourceEndUs: z.number(), segmentCount: z.number().int(), error: failureSchema }).passthrough()
const versionSchema = z.object({ id: z.string(), runId: z.string(), version: z.number().int(), state: z.string(), provenance: z.string(), segmentCount: z.number().int(), language: z.string().nullable(), createdBy: z.string().nullable(), restoredFromVersionId: z.string().nullable(), createdAt: z.string() }).passthrough()
// Field names mirror `transcriptSegmentDtoSchema` (shared/transcription.ts), which the server builds.
const segmentSchema = z.object({ id: z.string(), versionId: z.string(), ordinal: z.number().int(), startUs: z.number(), endUs: z.number(), text: z.string(), confidence: z.number().nullable(), speaker: z.string().nullable(), provenance: z.string(), revision: z.number().int().nullable(), editedAt: z.string().nullable() }).passthrough()
export type TranscriptionRun = z.infer<typeof runSchema>
export type TranscriptionChunk = z.infer<typeof chunkSchema>
export type TranscriptVersion = z.infer<typeof versionSchema>
export type TranscriptSegment = z.infer<typeof segmentSchema>
const runEnvelope = z.object({ run: runSchema })
const createEnvelope = runSchema.extend({ replayed: z.boolean() })
const versionsEnvelope = z.object({ versions: z.array(versionSchema), activeVersionId: z.string().nullable() })
const segmentsEnvelope = z.object({ segments: z.array(segmentSchema), total: z.number().int(), page: z.number().int(), pageSize: z.number().int(), version: z.number().int() })
const retriedEnvelope = z.object({ run: runSchema, retried: z.array(z.string()) })
const editEnvelope = z.object({ version: versionSchema, segment: segmentSchema })
const versionEnvelope = z.object({ version: versionSchema })
function csrfToken(): string | null { return document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length) ?? null }
async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown, responseType: 'json' | 'text' = 'json'): Promise<T> {
  const headers = new Headers({ Accept: responseType === 'text' ? 'text/plain, application/json;q=0.9' : 'application/json' })
  if (body !== undefined) { headers.set('Content-Type', 'application/json'); headers.set('Idempotency-Key', crypto.randomUUID()); const token = csrfToken(); if (token) headers.set('X-CSRF-Token', token) }
  let response: Response
  try { response = await fetch(path, { method, headers, credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch (error) { if (signal.aborted) throw error; throw new MediaApiError('NETWORK_ERROR') }
  const payload: unknown = responseType === 'text' ? await response.text().catch(() => '') : await response.json().catch(() => null)
  if (!response.ok) { const parsed = z.object({ error: z.string() }).safeParse(payload); throw new MediaApiError(parsed.success ? parsed.data.error : 'REQUEST_FAILED', response.status) }
  const parsed = schema.safeParse(payload); if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE', response.status); return parsed.data
}
const runPath = (id: string) => `/api/v1/transcriptions/${encodeURIComponent(id)}`
/** Provider identity and price shown to the user before any audio leaves the server. */
export interface TranscriptionEstimate {
  providerId: string; providerName: string; modelId: string; audioSeconds: number
  pricingConfigured: boolean; pricingCurrency: string | null
  estimatedCostUsd: string | null; costBasis: 'configured_pricing' | 'no_pricing'; sourceDurationUs: number
}
const estimateSchema: z.ZodType<TranscriptionEstimate> = z.object({
  providerId: z.string(), providerName: z.string(), modelId: z.string(), audioSeconds: z.number(),
  pricingConfigured: z.boolean(), pricingCurrency: z.string().nullable(),
  estimatedCostUsd: z.string().nullable(), costBasis: z.enum(['configured_pricing', 'no_pricing']), sourceDurationUs: z.number(),
})
export const transcriptionApi = {
  estimate: (projectId: string, pipelineRunId: string, signal: AbortSignal, language: string | null = null) => request(`/api/v1/projects/${encodeURIComponent(projectId)}/transcriptions/estimate?pipelineRunId=${encodeURIComponent(pipelineRunId)}${language ? `&language=${encodeURIComponent(language)}` : ''}`, estimateSchema, signal),
  start: async (projectId: string, pipelineRunId: string, language: string | null, signal: AbortSignal, expectedProviderId: string | null = null) => { const result = await request(`/api/v1/projects/${encodeURIComponent(projectId)}/transcriptions`, createEnvelope, signal, 'POST', { pipelineRunId, language, consent: true, expectedProviderId }); const { replayed, ...run } = result; return { run, replayed } },
  list: (projectId: string, signal: AbortSignal, page = 1, state: 'active' | 'terminal' | 'all' = 'all') => request(`/api/v1/projects/${encodeURIComponent(projectId)}/transcriptions?page=${page}&pageSize=50&state=${state}`, z.object({ runs: z.array(runSchema), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() }), signal),
  get: (id: string, signal: AbortSignal) => request(runPath(id), runEnvelope, signal),
  progress: (id: string, signal: AbortSignal) => request(`${runPath(id)}/progress`, runEnvelope, signal),
  cancel: (id: string, signal: AbortSignal) => request(`${runPath(id)}/cancel`, runEnvelope, signal, 'POST', {}),
  retry: (id: string, signal: AbortSignal) => request(`${runPath(id)}/retry`, retriedEnvelope, signal, 'POST', {}),
  resume: (id: string, signal: AbortSignal) => request(`${runPath(id)}/resume`, retriedEnvelope, signal, 'POST', {}),
  retryChunk: (id: string, chunkId: string, signal: AbortSignal) => request(`${runPath(id)}/chunks/${encodeURIComponent(chunkId)}/retry`, z.object({ run: runSchema, chunk: chunkSchema }), signal, 'POST', {}),
  versions: (id: string, signal: AbortSignal) => request(`${runPath(id)}/versions`, versionsEnvelope, signal),
  segments: (id: string, version: number | undefined, signal: AbortSignal, page = 1) => request(`${runPath(id)}/segments?page=${page}&pageSize=200${version === undefined ? '' : `&version=${version}`}`, segmentsEnvelope, signal),
  edit: (id: string, segmentId: string, patch: TranscriptEdit, signal: AbortSignal) => request(`${runPath(id)}/segments/${encodeURIComponent(segmentId)}`, editEnvelope, signal, 'PATCH', patch),
  restore: (id: string, versionId: string, signal: AbortSignal) => request(`${runPath(id)}/versions/${encodeURIComponent(versionId)}/restore`, versionEnvelope, signal, 'POST', {}),
  export: (id: string, format: TranscriptExportFormat, version: number | undefined, signal: AbortSignal) => request(`${runPath(id)}/export?format=${format}${version === undefined ? '' : `&version=${version}`}`, z.string(), signal, 'GET', undefined, 'text'),
}
export function transcriptionErrorCode(error: unknown): string { return error instanceof MediaApiError ? error.code : 'REQUEST_FAILED' }
