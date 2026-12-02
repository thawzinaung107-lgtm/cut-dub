import { z } from 'zod'
import {
  aiCapabilitySchema, aiConnectionTestResultSchema, aiGenerateResultSchema, aiModelDtoSchema, aiProviderDtoSchema,
  aiProtocolSchema, aiRouteDtoSchema, aiUsageSummarySchema,
} from '../../shared/ai'
import { MediaApiError } from './media'
import { voiceConfigSchema } from '../../shared/voice'

export type { AiProviderDto, AiModelDto, AiRouteDto, AiConnectionTestResult, AiGenerateResult, AiProtocol, AiCapability, AiPurpose } from '../../shared/ai'

const providers = z.object({ providers: z.array(aiProviderDtoSchema) })
const providerEnvelope = z.object({ provider: aiProviderDtoSchema })
const models = z.object({ models: z.array(aiModelDtoSchema) })
const modelEnvelope = z.object({ model: aiModelDtoSchema })
const routes = z.object({ routes: z.array(aiRouteDtoSchema) })
const routeEnvelope = z.object({ route: aiRouteDtoSchema })
const testResult = z.object({ result: aiConnectionTestResultSchema })
const voiceDto = voiceConfigSchema.extend({ id: z.string().uuid(), providerId: z.string().uuid() })
const voices = z.object({ voices: z.array(voiceDto) })
const voiceEnvelope = z.object({ voice: voiceDto })
const health = z.object({ checks: z.array(z.object({ result: z.string(), kind: z.string(), latencyMs: z.number().nullable(), modelCount: z.number().nullable(), checkedAt: z.string() })) })
const catalogue = z.object({
  protocols: z.array(z.object({ protocol: aiProtocolSchema, implemented: z.boolean(), capabilities: z.array(aiCapabilitySchema) })),
  capabilities: z.array(z.object({ capability: aiCapabilitySchema, implemented: z.boolean() })),
  implementedCapabilities: z.array(aiCapabilitySchema),
})
export type AiCatalogue = z.infer<typeof catalogue>

function csrf(): string | null {
  return document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length) ?? null
}
async function request<T>(path: string, schema: z.ZodType<T>, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' })
  if (method !== 'GET') {
    headers.set('Content-Type', 'application/json')
    const token = csrf()
    if (token) headers.set('X-CSRF-Token', token)
  }
  let response: Response
  try { response = await fetch(path, { method, headers, credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000) }) }
  catch (error) { if (signal?.aborted) throw error; throw new MediaApiError('NETWORK_ERROR') }
  const payload: unknown = response.status === 204 ? {} : await response.json().catch(() => null)
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(payload)
    throw new MediaApiError(error.success ? error.data.error : 'REQUEST_FAILED', response.status)
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new MediaApiError('INVALID_RESPONSE', response.status)
  return parsed.data
}

const base = '/api/v1/admin/ai'
export const aiAdminApi = {
  catalogue: (signal?: AbortSignal) => request(`${base}/catalogue`, catalogue, 'GET', undefined, signal),
  providers: (signal?: AbortSignal) => request(`${base}/providers`, providers, 'GET', undefined, signal),
  createProvider: (body: Record<string, unknown>, signal?: AbortSignal) => request(`${base}/providers`, providerEnvelope, 'POST', body, signal),
  updateProvider: (id: string, body: Record<string, unknown>, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}`, providerEnvelope, 'PATCH', body, signal),
  setCredential: (id: string, apiKey: string, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}/credential`, providerEnvelope, 'PUT', { apiKey }, signal),
  clearCredential: (id: string, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}/credential`, providerEnvelope, 'DELETE', {}, signal),
  removeProvider: (id: string, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}`, z.object({}), 'DELETE', {}, signal),
  testProvider: (id: string, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}/test`, testResult, 'POST', {}, signal),
  health: (id: string, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(id)}/health`, health, 'GET', undefined, signal),
  models: (providerId?: string, signal?: AbortSignal) => request(`${base}/models${providerId ? `?providerId=${encodeURIComponent(providerId)}` : ''}`, models, 'GET', undefined, signal),
  createModel: (providerId: string, body: Record<string, unknown>, signal?: AbortSignal) => request(`${base}/providers/${encodeURIComponent(providerId)}/models`, modelEnvelope, 'POST', body, signal),
  updateModel: (id: string, body: Record<string, unknown>, signal?: AbortSignal) => request(`${base}/models/${encodeURIComponent(id)}`, modelEnvelope, 'PATCH', body, signal),
  removeModel: (id: string, signal?: AbortSignal) => request(`${base}/models/${encodeURIComponent(id)}`, z.object({}), 'DELETE', {}, signal),
  voices: (signal?: AbortSignal) => request(`${base}/voices`, voices, 'GET', undefined, signal),
  createVoice: (body: Record<string, unknown>) => request(`${base}/voices`, voiceEnvelope, 'POST', body),
  updateVoice: (id: string, body: Record<string, unknown>) => request(`${base}/voices/${encodeURIComponent(id)}`, voiceEnvelope, 'PATCH', body),
  removeVoice: (id: string) => request(`${base}/voices/${encodeURIComponent(id)}`, z.object({}), 'DELETE', {}),
  routes: (signal?: AbortSignal) => request(`${base}/routes`, routes, 'GET', undefined, signal),
  setRoute: (body: Record<string, unknown>, signal?: AbortSignal) => request(`${base}/routes`, routeEnvelope, 'PUT', body, signal),
  usage: (window: '24h' | '7d' | '30d', signal?: AbortSignal) => request(`${base}/usage?window=${window}`, aiUsageSummarySchema, 'GET', undefined, signal),
}
export { aiGenerateResultSchema }
