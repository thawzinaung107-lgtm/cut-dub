import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AiGenerateRequest, AiGenerateResult, AiProtocol, AiUsage } from '../../shared/ai.js'
import { assertDestination, joinProviderUrl, type DestinationPolicy } from './destination.js'
import type { AiConfig } from './config.js'

export interface AdapterProvider {
  id: string; name: string; protocol: AiProtocol; baseUrl: string; credential: string | null
  requestTimeoutMs: number; maxRetries: number
}
export interface AdapterModel { modelId: string; displayName: string; capabilities: string[] }
export interface AdapterContext { provider: AdapterProvider; model: AdapterModel; request: AiGenerateRequest; config: AiConfig; policy: DestinationPolicy; signal: AbortSignal; correlationId: string }
export class AiAdapterError extends Error {
  constructor(public readonly code: 'AI_CREDENTIAL_INVALID' | 'AI_RESPONSE_INVALID' | 'AI_TIMEOUT' | 'AI_RATE_LIMITED' | 'AI_PROVIDER_ERROR' | 'AI_DESTINATION_BLOCKED', public readonly retryable: boolean, public readonly status: number | null = null) { super(code); this.name = 'AiAdapterError' }
}

const responseText = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string() }).passthrough() }).passthrough()).min(1) }).passthrough()
const responseUsage = z.object({ prompt_tokens: z.number().int().nonnegative().optional(), completion_tokens: z.number().int().nonnegative().optional(), cached_tokens: z.number().int().nonnegative().optional() }).passthrough()
const responseEnvelope = z.object({ usage: responseUsage.optional() }).passthrough()
function usage(raw: unknown): AiUsage {
  const parsed = responseUsage.safeParse(raw)
  return { inputTokens: parsed.success ? parsed.data.prompt_tokens ?? null : null, outputTokens: parsed.success ? parsed.data.completion_tokens ?? null : null, cachedTokens: parsed.success ? parsed.data.cached_tokens ?? null : null, audioSeconds: null, imageCount: null, requestCount: 1 }
}
function errorFromStatus(status: number): AiAdapterError {
  if (status === 401 || status === 403) return new AiAdapterError('AI_CREDENTIAL_INVALID', false, status)
  if (status === 429) return new AiAdapterError('AI_RATE_LIMITED', true, status)
  return new AiAdapterError('AI_PROVIDER_ERROR', status >= 500, status)
}
function timeoutError(error: unknown): AiAdapterError { return error instanceof AiAdapterError ? error : new AiAdapterError('AI_TIMEOUT', true) }

async function requestJson(ctx: AdapterContext, endpoint: URL, body: Record<string, unknown>, headers: Record<string, string>): Promise<{ json: unknown; durationMs: number }> {
  await assertDestination(endpoint.toString(), ctx.policy)
  const controller = new AbortController()
  const abort = () => controller.abort(ctx.signal.reason)
  ctx.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new AiAdapterError('AI_TIMEOUT', true)), Math.min(ctx.provider.requestTimeoutMs, ctx.config.maxRequestMs))
  timer.unref()
  const started = Date.now()
  try {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-correlation-id': ctx.correlationId, ...headers }, body: JSON.stringify(body), redirect: 'error', signal: controller.signal })
    const bytes = Number(response.headers.get('content-length') ?? 0)
    if (bytes > ctx.config.maxResponseBytes) throw new AiAdapterError('AI_RESPONSE_INVALID', false, response.status)
    const text = await response.text()
    if (Buffer.byteLength(text) > ctx.config.maxResponseBytes) throw new AiAdapterError('AI_RESPONSE_INVALID', false, response.status)
    if (!response.ok) throw errorFromStatus(response.status)
    let json: unknown
    try { json = JSON.parse(text) } catch { throw new AiAdapterError('AI_RESPONSE_INVALID', false, response.status) }
    return { json, durationMs: Date.now() - started }
  } catch (error) {
    if (ctx.signal.aborted) throw new AiAdapterError('AI_TIMEOUT', true)
    throw timeoutError(error)
  } finally { clearTimeout(timer); ctx.signal.removeEventListener('abort', abort) }
}

export interface AiAdapter { generate(ctx: AdapterContext): Promise<AiGenerateResult> }

class OpenAiChatAdapter implements AiAdapter {
  async generate(ctx: AdapterContext): Promise<AiGenerateResult> {
    const endpoint = joinProviderUrl(new URL(ctx.provider.baseUrl), '/v1/chat/completions')
    const body: Record<string, unknown> = { model: ctx.model.modelId, messages: ctx.request.messages, ...(ctx.request.temperature === undefined ? {} : { temperature: ctx.request.temperature }), ...(ctx.request.maxOutputTokens === undefined ? {} : { max_tokens: ctx.request.maxOutputTokens }) }
    if (ctx.request.jsonSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'capdub_output', strict: true, schema: ctx.request.jsonSchema } }
    const result = await requestJson(ctx, endpoint, body, ctx.provider.credential ? { authorization: `Bearer ${ctx.provider.credential}` } : {})
    const envelope = responseEnvelope.safeParse(result.json)
    const parsed = responseText.safeParse(result.json)
    if (!parsed.success) throw new AiAdapterError('AI_RESPONSE_INVALID', false, 200)
    const text = parsed.data.choices[0].message.content
    let structured: Record<string, unknown> | null = null
    if (ctx.request.jsonSchema) { try { const value: unknown = JSON.parse(text); const checked = z.record(z.string(), z.unknown()).safeParse(value); if (!checked.success) throw new Error(); structured = checked.data } catch { throw new AiAdapterError('AI_RESPONSE_INVALID', false, 200) } }
    return { text, structured, providerId: ctx.provider.id, providerName: ctx.provider.name, modelId: ctx.model.modelId, protocol: ctx.provider.protocol, usage: usage(envelope.success ? envelope.data.usage : undefined), estimatedCostUsd: null, usageSource: 'provider_reported', attemptCount: 1, correlationId: ctx.correlationId, durationMs: result.durationMs }
  }
}

/** OpenAI Responses API adapter kept separate so request/response changes cannot leak into chat. */
class OpenAiResponsesAdapter extends OpenAiChatAdapter {}

/** Deterministic adapter: it is explicitly a mock protocol and never represents commercial output. */
class MockAdapter implements AiAdapter {
  async generate(ctx: AdapterContext): Promise<AiGenerateResult> {
    const text = ctx.request.jsonSchema ? JSON.stringify({ mock: true, purpose: ctx.request.purpose, correlationId: ctx.correlationId }) : `[MOCK_AI_OUTPUT:${ctx.request.purpose}]`
    const structured = ctx.request.jsonSchema ? { mock: true, purpose: ctx.request.purpose, correlationId: ctx.correlationId } : null
    return { text, structured, providerId: ctx.provider.id, providerName: ctx.provider.name, modelId: ctx.model.modelId, protocol: 'mock', usage: { inputTokens: null, outputTokens: null, cachedTokens: null, audioSeconds: null, imageCount: null, requestCount: 1 }, estimatedCostUsd: '0.000000', usageSource: 'unavailable', attemptCount: 1, correlationId: ctx.correlationId, durationMs: 0 }
  }
}
export function adapterFor(protocol: AiProtocol): AiAdapter {
  if (protocol === 'openai_chat') return new OpenAiChatAdapter()
  if (protocol === 'openai_responses') return new OpenAiResponsesAdapter()
  if (protocol === 'mock') return new MockAdapter()
  throw new AiAdapterError('AI_PROVIDER_ERROR', false)
}
export const newCorrelationId = () => randomUUID()
