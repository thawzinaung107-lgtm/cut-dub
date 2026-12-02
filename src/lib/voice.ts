import { z } from 'zod'
import { voiceConfigSchema, type VoiceCreate, type VoiceRun, type VoiceVersion, type VoicePlacement } from '../../shared/voice'
import { MediaApiError } from './media'
export type { VoiceConfig, VoiceRun, VoiceVersion, VoicePlacement } from '../../shared/voice'

const voice = voiceConfigSchema.extend({ id: z.string(), providerId: z.string() })
const run = z.object({
  id: z.string(), projectId: z.string().nullable(), recapRunId: z.string().nullable(), scriptVersionId: z.string().nullable(), scriptVersion: z.number().nullable(),
  voice, state: z.enum(['queued', 'generating', 'completed', 'failed', 'cancelled', 'outcome_unknown']), progress: z.number(), lineCount: z.number(), completedLines: z.number(),
  activeVersion: z.number().nullable(), synthetic: z.boolean(), provider: z.string(), model: z.string(), contractVersion: z.number(), adapterVersion: z.number(),
  failure: z.object({ code: z.string(), retryable: z.boolean() }).nullable(), createdAt: z.string(), completedAt: z.string().nullable(),
})
const placement = z.object({ lineId: z.string(), ordinal: z.number(), text: z.string(), advisoryStartUs: z.number().nullable(), advisoryEndUs: z.number().nullable(), rawArtifactId: z.string(), normalizedArtifactId: z.string(), durationUs: z.number(), startUs: z.number(), endUs: z.number(), overflowUs: z.number(), synthetic: z.boolean() })
const version = z.object({ id: z.string(), runId: z.string(), version: z.number(), totalDurationUs: z.number(), combinedArtifactId: z.string(), placements: z.array(placement), createdAt: z.string() })
const signed = z.object({ url: z.string().url(), expiresAt: z.union([z.string(), z.number()]) })
export type VoiceAudioUrl = z.infer<typeof signed>
async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, method = 'GET', body?: unknown, key?: string, text = false): Promise<T> {
  const headers = new Headers({ Accept: text ? 'text/plain, application/json;q=0.9' : 'application/json' })
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    if (key) headers.set('Idempotency-Key', key)
    const csrf = document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  let response: Response
  try { response = await fetch(path, { method, headers, credentials: 'include', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), body: body === undefined ? undefined : JSON.stringify(body) }) }
  catch (cause) { if (signal.aborted) throw cause; throw new MediaApiError('NETWORK_ERROR') }
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
    throw new MediaApiError(error.success ? error.data.error : 'REQUEST_FAILED', response.status)
  }
  const parsed = schema.safeParse(text ? await response.text() : await response.json().catch(() => null))
  if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE')
  return parsed.data
}
const project = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}/voice-runs`
const path = (id: string) => `/api/v1/voice-runs/${encodeURIComponent(id)}`
export const voiceApi = {
  voices: (s: AbortSignal) => request('/api/v1/voices', z.object({ voices: z.array(voice) }), s),
  preview: (id: string, expectedProviderId: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(`/api/v1/voices/${encodeURIComponent(id)}/preview`, z.object({ run }), s, 'POST', { consent: true, expectedProviderId }),
  start: (id: string, body: VoiceCreate, key: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(project(id), z.object({ run }), s, 'POST', body, key),
  list: (id: string, s: AbortSignal, recapRunId?: string): Promise<{ runs: VoiceRun[] }> => request(`${project(id)}${recapRunId ? `?recapRunId=${encodeURIComponent(recapRunId)}` : ''}`, z.object({ runs: z.array(run) }), s),
  get: (id: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(path(id), z.object({ run }), s),
  cancel: (id: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(`${path(id)}/cancel`, z.object({ run }), s, 'POST', {}),
  retry: (id: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(`${path(id)}/retry`, z.object({ run }), s, 'POST', {}),
  versions: (id: string, s: AbortSignal): Promise<{ versions: VoiceVersion[] }> => request(`${path(id)}/versions`, z.object({ versions: z.array(version) }), s),
  lines: (id: string, v: number, s: AbortSignal): Promise<{ version: number; lines: VoicePlacement[] }> => request(`${path(id)}/lines?version=${v}`, z.object({ version: z.number(), lines: z.array(placement) }), s),
  timeline: (id: string, v: number, s: AbortSignal): Promise<{ version: VoiceVersion }> => request(`${path(id)}/timeline?version=${v}`, z.object({ version }), s),
  regenerate: (id: string, lineId: string, expectedVersion: number, key: string, s: AbortSignal): Promise<{ run: VoiceRun }> => request(`${path(id)}/lines/${encodeURIComponent(lineId)}/regenerate`, z.object({ run }), s, 'POST', { expectedVersion }, key),
  audio: (id: string, v: number | undefined, artifactId: string | undefined, s: AbortSignal): Promise<VoiceAudioUrl> => {
    const query = new URLSearchParams()
    if (v !== undefined) query.set('version', String(v))
    if (artifactId) query.set('artifactId', artifactId)
    return request(`${path(id)}/audio?${query}`, signed, s)
  },
  export: (id: string, v: number, format: 'srt' | 'vtt', s: AbortSignal) => request(`${path(id)}/export?version=${v}&format=${format}`, z.string(), s, 'GET', undefined, undefined, true),
}
export const voiceErrorCode = (cause: unknown) => cause instanceof MediaApiError ? cause.code : 'REQUEST_FAILED'
export const voiceActive = (state: string) => state === 'queued' || state === 'generating'
