import type { PoolClient } from 'pg'
import { z } from 'zod'
import { pool } from '../../db/client.js'
import {
  aiGenerateRequestSchema, aiGenerateResultSchema, aiPurposeCapability, formatUsd,
  isTranslationProtocol, isRecapProtocol, type AiGenerateRequest, type AiGenerateResult, type AiProtocol, type AiPurpose, type AiUsage, type TranslationProtocol, type RecapProtocol,
} from '../../shared/ai.js'
import { getAiConfig } from './config.js'
import { adapterFor, AiAdapterError, newCorrelationId, type AdapterContext } from './adapters.js'
import { getDestinationPolicy } from './destination.js'
import { getProviderRow } from './service.js'
import { CredentialError, decryptCredential, getCredentialKeys } from './credentials.js'
import { TRANSLATION_ADAPTER_VERSION, TRANSLATION_CONTRACT_VERSION, TRANSLATION_PROMPT_VERSION, type TranslationSourceSegment } from '../../shared/translation.js'
import { createTranslationAdapter, type TranslationCallOptions, type TranslationResult } from './translation-adapters.js'
import { RECAP_ADAPTER_VERSION, RECAP_CONTRACT_VERSION, RECAP_PROMPT_VERSION, type RecapSourceSegment, type RecapStyle, type RecapLength } from '../../shared/recap.js'
import { createRecapAdapter, type RecapCallOptions, type RecapResult } from './recap-adapters.js'
import { isVoiceProtocol, type VoiceProtocol } from '../../shared/ai.js'
import { VOICE_CONTRACT_VERSION, VOICE_ADAPTER_VERSION, type VoiceConfig } from '../../shared/voice.js'
import { createVoiceAdapter, type VoiceResult } from './voice-adapters.js'

export class AiGatewayError extends Error {
  constructor(public readonly code: string, public readonly retryable: boolean, public readonly status: 400 | 404 | 409 | 429 | 503 = 503) { super(code); this.name = 'AiGatewayError' }
}

interface RouteRow { primary_model_id: string | null; fallback_model_id: string | null; fallback_authorized: boolean; enabled: boolean }
interface ModelExecution {
  id: string; model_id: string; display_name: string; capabilities: string[]; provider_id: string; provider_name: string
  protocol: AiProtocol; base_url: string; enabled: boolean
  provider_enabled: boolean; credential_ciphertext: string | null; request_timeout_ms: number; max_retries: number
  input_cost_per_million: string | null; output_cost_per_million: string | null
}
const EMPTY_USAGE: AiUsage = { inputTokens: null, outputTokens: null, cachedTokens: null, audioSeconds: null, imageCount: null, requestCount: 1 }
const delay = (ms: number): Promise<void> => { const { promise, resolve } = Promise.withResolvers<void>(); const timer = setTimeout(resolve, ms); timer.unref(); return promise }

function classify(error: unknown): AiGatewayError {
  if (error instanceof AiGatewayError) return error
  // A stored credential that cannot be decrypted is an operator problem, never a provider fault:
  // report it as unavailable and never retry or fall back with a different key.
  if (error instanceof CredentialError) return new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false, 503)
  if (error instanceof AiAdapterError) {
    const status = error.status === 429 ? 429 : 503
    return new AiGatewayError(error.code, error.retryable, status)
  }
  return new AiGatewayError('AI_PROVIDER_ERROR', true)
}

/**
 * Configured-price cost estimate in integer micro-USD. Returns null when the operator has not
 * configured pricing: an unknown price is never invented. This is an *estimate*, not an invoice.
 */
export function estimateCostMicros(model: { input_cost_per_million: string | null; output_cost_per_million: string | null }, usage: AiUsage): bigint | null {
  if (!model.input_cost_per_million || !model.output_cost_per_million) return null
  const inputTokens = usage.inputTokens ?? 0, outputTokens = usage.outputTokens ?? 0
  if (usage.inputTokens === null && usage.outputTokens === null) return null
  const toMicros = (perMillion: string, tokens: number): bigint => {
    const [whole, fraction = ''] = perMillion.split('.')
    const scaled = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6))
    return (scaled * BigInt(tokens)) / 1_000_000n
  }
  return toMicros(model.input_cost_per_million, inputTokens) + toMicros(model.output_cost_per_million, outputTokens)
}

async function spentMicros(ownerId: string | null, since: string): Promise<bigint> {
  const { rows: [row] } = ownerId
    ? await pool.query<{ total: string | null }>("SELECT coalesce(sum(estimated_cost_micros),0)::text AS total FROM ai_request_usage WHERE owner_id=$1 AND created_at >= $2", [ownerId, since])
    : await pool.query<{ total: string | null }>("SELECT coalesce(sum(estimated_cost_micros),0)::text AS total FROM ai_request_usage WHERE created_at >= $1", [since])
  return BigInt(row.total ?? '0')
}

async function assertBudget(ownerId: string | null) {
  const config = getAiConfig()
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  if (config.globalDailyBudgetMicros > 0n && await spentMicros(null, since) >= config.globalDailyBudgetMicros) throw new AiGatewayError('AI_BUDGET_EXCEEDED', false, 429)
  if (ownerId && config.perUserDailyBudgetMicros > 0n && await spentMicros(ownerId, since) >= config.perUserDailyBudgetMicros) throw new AiGatewayError('AI_BUDGET_EXCEEDED', false, 429)
}

/** Candidate models in administrator order; the fallback is only included when explicitly authorized. */
async function candidates(purpose: AiPurpose): Promise<ModelExecution[]> {
  const { rows: [route] } = await pool.query<RouteRow>('SELECT * FROM ai_capability_routes WHERE purpose=$1 AND enabled=true', [purpose])
  if (!route) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false, 503)
  const ids = [route.primary_model_id, route.fallback_authorized ? route.fallback_model_id : null].filter((id): id is string => Boolean(id))
  if (!ids.length) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false, 503)
  const { rows } = await pool.query<ModelExecution>(`SELECT m.id,m.model_id,m.display_name,m.capabilities,p.id AS provider_id,p.name AS provider_name,p.protocol,p.base_url,m.enabled,p.enabled AS provider_enabled,p.credential_ciphertext,p.request_timeout_ms,p.max_retries,m.input_cost_per_million,m.output_cost_per_million
    FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],m.id)`, [ids])
  return rows.filter((row) => row.enabled && row.provider_enabled)
}

interface UsageWrite {
  ownerId: string | null; model: ModelExecution | null; request: AiGenerateRequest; outcome: 'completed' | 'failed' | 'cancelled' | 'ambiguous'
  usage: AiUsage; durationMs: number; correlationId: string; errorCode: string | null; attempts: number; costMicros: bigint | null
}
async function recordUsage(write: UsageWrite) {
  const usageSource = write.usage.inputTokens !== null || write.usage.outputTokens !== null ? 'provider_reported' : 'unavailable'
  await pool.query(`INSERT INTO ai_request_usage(owner_id,provider_id,model_id,purpose,capability,outcome,usage_source,input_tokens,output_tokens,cached_tokens,audio_seconds,image_count,request_count,estimated_cost_micros,cost_basis,duration_ms,correlation_id,attempts,error_code)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`, [
    write.ownerId, write.model?.provider_id ?? null, write.model?.model_id ?? null, write.request.purpose, aiPurposeCapability[write.request.purpose],
    write.outcome, usageSource, write.usage.inputTokens, write.usage.outputTokens, write.usage.cachedTokens, write.usage.audioSeconds,
    write.usage.imageCount, write.usage.requestCount, write.costMicros, write.costMicros === null ? 'no_pricing' : 'configured_pricing',
    write.durationMs, write.correlationId, Math.max(write.attempts, 0), write.errorCode,
  ])
}

/**
 * Execute one generation request. Retries only errors the transport classifies as retryable, and
 * moves to the configured fallback only when the administrator authorized one for this purpose.
 */
export async function generateText(ownerId: string | null, rawRequest: unknown, signal: AbortSignal): Promise<AiGenerateResult> {
  const parsed = aiGenerateRequestSchema.safeParse(rawRequest)
  if (!parsed.success) throw new AiGatewayError('AI_REQUEST_INVALID', false, 400)
  const request = parsed.data
  if (request.purpose === 'recap_script' || ['speech_to_text', 'translation', 'recap', 'text_to_speech'].includes(aiPurposeCapability[request.purpose])) throw new AiGatewayError('AI_CAPABILITY_NOT_IMPLEMENTED', false, 503)
  const config = getAiConfig()
  if (config.killSwitch) throw new AiGatewayError('AI_PROVIDER_DISABLED', false, 503)
  await assertBudget(ownerId)
  const correlationId = request.correlationId ?? newCorrelationId()
  const models = await candidates(request.purpose)
  if (!models.length) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false, 503)
  const started = Date.now()
  let attempts = 0
  let last: AiGatewayError | null = null
  for (const model of models) {
    let credential: string | null = null
    try {
      if (model.credential_ciphertext) credential = decryptCredential(model.credential_ciphertext, getCredentialKeys())
      if (model.protocol !== 'mock' && !credential) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false, 503)
      const provider = await getProviderRow(model.provider_id)
      const adapter = adapterFor(model.protocol)
      const context: AdapterContext = {
        provider: { id: provider.id, name: provider.name, protocol: provider.protocol, baseUrl: provider.base_url, credential, requestTimeoutMs: provider.request_timeout_ms, maxRetries: provider.max_retries },
        model: { modelId: model.model_id, displayName: model.display_name, capabilities: model.capabilities },
        request, config, policy: getDestinationPolicy(), signal, correlationId,
      }
      const retries = Math.min(config.maxRetries, model.max_retries)
      for (let retry = 0; retry <= retries; retry += 1) {
        if (signal.aborted) throw new AiGatewayError('AI_CANCELLED', false, 409)
        attempts += 1
        try {
          const result = await adapter.generate(context)
          const usage = result.usage
          const costMicros = estimateCostMicros(model, usage)
          const parsedresult = aiGenerateResultSchema.parse({ ...result, estimatedCostUsd: costMicros === null ? null : formatUsd(costMicros), usageSource: costMicros === null ? result.usageSource : result.usageSource, attemptCount: attempts, durationMs: Date.now() - started })
          await recordUsage({ ownerId, model, request, outcome: 'completed', usage, durationMs: parsedresult.durationMs, correlationId, errorCode: null, attempts, costMicros })
          return parsedresult
        } catch (error) {
          last = classify(error)
          if (last.code === 'AI_CANCELLED') {
            await recordUsage({ ownerId, model, request, outcome: 'cancelled', usage: EMPTY_USAGE, durationMs: Date.now() - started, correlationId, errorCode: 'AI_CANCELLED', attempts, costMicros: null })
            throw last
          }
          if (!last.retryable || retry >= retries) break
          await delay(Math.min(config.retryMaxDelayMs, config.retryBaseMs * 2 ** retry) + Math.floor(Math.random() * 100))
        }
      }
      // A non-retryable failure must not silently promote private data to another provider.
      if (!last?.retryable) break
    } catch (error) {
      last = classify(error)
      if (!last.retryable) break
    }
  }
  const finalError = last ?? new AiGatewayError('AI_PROVIDER_ERROR', true)
  await recordUsage({ ownerId, model: models[0], request, outcome: 'failed', usage: EMPTY_USAGE, durationMs: Date.now() - started, correlationId, errorCode: finalError.code, attempts, costMicros: null })
  throw finalError
}

export async function routePreview(purpose: AiPurpose) {
  // A preview of an unrouted purpose is an empty candidate list, not an error: the administrator
  // is asking "what would run", and the honest answer is "nothing".
  const models = await candidates(purpose).catch((error: unknown) => {
    if (error instanceof AiGatewayError && error.code === 'AI_ROUTE_UNAVAILABLE') return []
    throw error
  })
  return models.map((model) => ({ providerId: model.provider_id, providerName: model.provider_name, modelId: model.model_id, protocol: model.protocol, capabilities: model.capabilities }))
}

/** Non-secret execution and price snapshot persisted by the durable translation run. */
export interface TranslationProviderSnapshot {
  providerId: string; provider: string; modelRecordId: string; model: string; protocol: TranslationProtocol
  baseUrl: string; requestTimeoutMs: number; contextWindow: number; maxOutputTokens: number
  input_cost_per_million: string; output_cost_per_million: string
  pricingCurrency: 'USD'; pricingUnit: 'per_million_tokens'
  contractVersion: number; adapterVersion: number; promptVersion: number
}
interface TranslationExecutionRow extends ModelExecution {
  context_window: number | null; max_output_tokens: number | null
  pricing_currency: string | null; pricing_unit: string | null
}
const translationSnapshotSchema = z.object({
  providerId: z.string().uuid(), provider: z.string().min(1), modelRecordId: z.string().uuid(), model: z.string().min(1),
  protocol: z.enum(['openai_chat', 'mock']), baseUrl: z.string().url(), requestTimeoutMs: z.number().int().positive(),
  contextWindow: z.number().int().positive().safe(), maxOutputTokens: z.number().int().positive().max(200_000),
  input_cost_per_million: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/), output_cost_per_million: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
  pricingCurrency: z.literal('USD'), pricingUnit: z.literal('per_million_tokens'),
  contractVersion: z.literal(TRANSLATION_CONTRACT_VERSION), adapterVersion: z.literal(TRANSLATION_ADAPTER_VERSION), promptVersion: z.literal(TRANSLATION_PROMPT_VERSION),
}).strict().refine((value) => value.maxOutputTokens < value.contextWindow)

/** Resolve only the enabled primary. Pinned execution never consults routing or chooses a fallback. */
export async function resolveTranslationProvider(client?: PoolClient, pinned?: TranslationProviderSnapshot): Promise<TranslationProviderSnapshot> {
  if (getAiConfig().killSwitch) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  const db = client ?? pool
  let modelRecordId: string
  if (pinned) {
    if (!translationSnapshotSchema.safeParse(pinned).success) throw new AiGatewayError('AI_REQUEST_INVALID', false, 400)
    modelRecordId = pinned.modelRecordId
  } else {
    const { rows: [route] } = await db.query<RouteRow>("SELECT * FROM ai_capability_routes WHERE purpose='translation' AND enabled=true")
    if (!route?.primary_model_id) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
    modelRecordId = route.primary_model_id
  }
  const { rows: [model] } = await db.query<TranslationExecutionRow>(`SELECT m.id,m.model_id,m.display_name,m.capabilities,m.context_window,m.max_output_tokens,m.enabled,
    m.input_cost_per_million,m.output_cost_per_million,m.pricing_currency,m.pricing_unit,
    p.id AS provider_id,p.name AS provider_name,p.protocol,p.base_url,p.enabled AS provider_enabled,p.credential_ciphertext,p.request_timeout_ms,p.max_retries
    FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=$1`, [modelRecordId])
  if (!model) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
  if (!model.provider_enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (!model.enabled) throw new AiGatewayError('AI_MODEL_DISABLED', false)
  if (!model.capabilities.includes('translation') || !isTranslationProtocol(model.protocol)) throw new AiGatewayError('AI_CAPABILITY_UNSUPPORTED', false)
  if (pinned && (model.provider_id !== pinned.providerId || model.model_id !== pinned.model || model.protocol !== pinned.protocol || model.base_url !== pinned.baseUrl)) throw new AiGatewayError('TRANSLATION_PROVIDER_CHANGED', false, 409)
  if (model.protocol !== 'mock') {
    if (!model.credential_ciphertext) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
    try { decryptCredential(model.credential_ciphertext, getCredentialKeys()) } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
  }
  if (pinned) return pinned
  if (model.pricing_currency !== 'USD' || model.pricing_unit !== 'per_million_tokens' || model.input_cost_per_million === null || model.output_cost_per_million === null) throw new AiGatewayError('AI_PRICING_REQUIRED', false)
  const snapshot = translationSnapshotSchema.safeParse({
    providerId: model.provider_id, provider: model.provider_name, modelRecordId: model.id, model: model.model_id, protocol: model.protocol,
    baseUrl: model.base_url, requestTimeoutMs: model.request_timeout_ms, contextWindow: model.context_window, maxOutputTokens: model.max_output_tokens,
    input_cost_per_million: model.input_cost_per_million, output_cost_per_million: model.output_cost_per_million,
    pricingCurrency: model.pricing_currency, pricingUnit: model.pricing_unit,
    contractVersion: TRANSLATION_CONTRACT_VERSION, adapterVersion: TRANSLATION_ADAPTER_VERSION, promptVersion: TRANSLATION_PROMPT_VERSION,
  })
  if (!snapshot.success) throw new AiGatewayError('TRANSLATION_PROVIDER_LIMIT', false)
  return snapshot.data
}

/** One admitted batch, exactly one adapter invocation: accounting and durable retry belong to the domain. */
export async function executeTranslationBatch(input: {
  provider: TranslationProviderSnapshot; sourceLanguage: string; targetLanguage: string
  segments: readonly TranslationSourceSegment[]; signal?: AbortSignal; correlationId?: string
  fetchImpl?: typeof fetch
}): Promise<TranslationResult> {
  const admitted = await resolveTranslationProvider(undefined, input.provider)
  // Fetch credentials afresh, but never replace the admitted provider, model, endpoint or limits.
  const current = await getProviderRow(admitted.providerId)
  if (getAiConfig().killSwitch || !current.enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (current.protocol !== admitted.protocol || current.base_url !== admitted.baseUrl) throw new AiGatewayError('TRANSLATION_PROVIDER_CHANGED', false, 409)
  let apiKey = ''
  if (admitted.protocol !== 'mock') {
    try { apiKey = current.credential_ciphertext ? decryptCredential(current.credential_ciphertext, getCredentialKeys()) : '' } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
    if (!apiKey) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
  }
  const config = getAiConfig()
  const adapter = createTranslationAdapter({
    protocol: admitted.protocol, baseUrl: admitted.baseUrl, apiKey, modelId: admitted.model,
    contextWindow: admitted.contextWindow, maxOutputTokens: admitted.maxOutputTokens,
    requestTimeoutMs: admitted.requestTimeoutMs, maxResponseBytes: config.maxResponseBytes, destinationPolicy: getDestinationPolicy(),
  })
  const options: TranslationCallOptions = { signal: input.signal, correlationId: input.correlationId, maxRequestMs: config.maxRequestMs, maxResponseBytes: config.maxResponseBytes, fetchImpl: input.fetchImpl }
  return adapter.translate({ sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage, segments: input.segments }, options)
}

/** Non-secret execution and configured-price snapshot pinned by a durable recap run. */
export interface RecapProviderSnapshot {
  providerId: string; provider: string; modelRecordId: string; model: string; protocol: RecapProtocol
  baseUrl: string; requestTimeoutMs: number; contextWindow: number; maxOutputTokens: number
  input_cost_per_million: string; output_cost_per_million: string
  pricingCurrency: 'USD'; pricingUnit: 'per_million_tokens'
  contractVersion: number; adapterVersion: number; promptVersion: number
}
const recapSnapshotSchema = z.object({
  providerId: z.string().uuid(), provider: z.string().min(1), modelRecordId: z.string().uuid(), model: z.string().min(1),
  protocol: z.enum(['openai_chat', 'mock']), baseUrl: z.string().url(), requestTimeoutMs: z.number().int().positive(),
  contextWindow: z.number().int().positive().safe(), maxOutputTokens: z.number().int().positive().max(200_000),
  input_cost_per_million: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/), output_cost_per_million: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
  pricingCurrency: z.literal('USD'), pricingUnit: z.literal('per_million_tokens'),
  contractVersion: z.literal(RECAP_CONTRACT_VERSION), adapterVersion: z.literal(RECAP_ADAPTER_VERSION), promptVersion: z.literal(RECAP_PROMPT_VERSION),
}).strict().refine((value) => value.maxOutputTokens < value.contextWindow)

/** Resolve only the enabled primary. Pinned execution never consults the route or fallback. */
export async function resolveRecapProvider(client?: PoolClient, pinned?: RecapProviderSnapshot): Promise<RecapProviderSnapshot> {
  if (getAiConfig().killSwitch) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  const db = client ?? pool
  let modelRecordId: string
  if (pinned) {
    if (!recapSnapshotSchema.safeParse(pinned).success) throw new AiGatewayError('AI_REQUEST_INVALID', false, 400)
    modelRecordId = pinned.modelRecordId
  } else {
    const { rows: [route] } = await db.query<RouteRow>("SELECT * FROM ai_capability_routes WHERE purpose='recap' AND enabled=true")
    if (!route?.primary_model_id) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
    modelRecordId = route.primary_model_id
  }
  const { rows: [model] } = await db.query<TranslationExecutionRow>(`SELECT m.id,m.model_id,m.display_name,m.capabilities,m.context_window,m.max_output_tokens,m.enabled,
    m.input_cost_per_million,m.output_cost_per_million,m.pricing_currency,m.pricing_unit,
    p.id AS provider_id,p.name AS provider_name,p.protocol,p.base_url,p.enabled AS provider_enabled,p.credential_ciphertext,p.request_timeout_ms,p.max_retries
    FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=$1`, [modelRecordId])
  if (!model) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
  if (!model.provider_enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (!model.enabled) throw new AiGatewayError('AI_MODEL_DISABLED', false)
  if (!model.capabilities.includes('recap') || !isRecapProtocol(model.protocol)) throw new AiGatewayError('AI_CAPABILITY_UNSUPPORTED', false)
  if (pinned && (model.provider_id !== pinned.providerId || model.model_id !== pinned.model || model.protocol !== pinned.protocol || model.base_url !== pinned.baseUrl)) throw new AiGatewayError('RECAP_PROVIDER_CHANGED', false, 409)
  if (model.protocol !== 'mock') {
    if (!model.credential_ciphertext) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
    try { decryptCredential(model.credential_ciphertext, getCredentialKeys()) } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
  }
  if (pinned) return pinned
  if (model.pricing_currency !== 'USD' || model.pricing_unit !== 'per_million_tokens' || model.input_cost_per_million === null || model.output_cost_per_million === null) throw new AiGatewayError('AI_PRICING_REQUIRED', false)
  const snapshot = recapSnapshotSchema.safeParse({
    providerId: model.provider_id, provider: model.provider_name, modelRecordId: model.id, model: model.model_id, protocol: model.protocol,
    baseUrl: model.base_url, requestTimeoutMs: model.request_timeout_ms, contextWindow: model.context_window, maxOutputTokens: model.max_output_tokens,
    input_cost_per_million: model.input_cost_per_million, output_cost_per_million: model.output_cost_per_million,
    pricingCurrency: model.pricing_currency, pricingUnit: model.pricing_unit,
    contractVersion: RECAP_CONTRACT_VERSION, adapterVersion: RECAP_ADAPTER_VERSION, promptVersion: RECAP_PROMPT_VERSION,
  })
  if (!snapshot.success) throw new AiGatewayError('RECAP_PROVIDER_LIMIT', false)
  return snapshot.data
}

/** Exactly one adapter invocation; reservation, settlement and safe retries belong to the domain. */
export async function executeRecapBatch(input: {
  provider: RecapProviderSnapshot; sourceLanguage: string; targetLanguage: string; style: RecapStyle; length: RecapLength
  segments: readonly RecapSourceSegment[]; signal?: AbortSignal; correlationId?: string; fetchImpl?: typeof fetch
}): Promise<RecapResult> {
  const admitted = await resolveRecapProvider(undefined, input.provider)
  const current = await getProviderRow(admitted.providerId)
  if (getAiConfig().killSwitch || !current.enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (current.protocol !== admitted.protocol || current.base_url !== admitted.baseUrl) throw new AiGatewayError('RECAP_PROVIDER_CHANGED', false, 409)
  let apiKey = ''
  if (admitted.protocol !== 'mock') {
    try { apiKey = current.credential_ciphertext ? decryptCredential(current.credential_ciphertext, getCredentialKeys()) : '' } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
    if (!apiKey) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
  }
  const config = getAiConfig()
  const adapter = createRecapAdapter({
    protocol: admitted.protocol, baseUrl: admitted.baseUrl, apiKey, modelId: admitted.model,
    contextWindow: admitted.contextWindow, maxOutputTokens: admitted.maxOutputTokens,
    requestTimeoutMs: admitted.requestTimeoutMs, maxResponseBytes: config.maxResponseBytes, destinationPolicy: getDestinationPolicy(),
  })
  const options: RecapCallOptions = { signal: input.signal, correlationId: input.correlationId, maxRequestMs: config.maxRequestMs, maxResponseBytes: config.maxResponseBytes, fetchImpl: input.fetchImpl }
  return adapter.recap({ sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage, style: input.style, length: input.length, segments: input.segments }, options)
}

/** Non-secret, immutable execution and configured USD character price. */
export interface VoiceProviderSnapshot {
  providerId: string; provider: string; modelRecordId: string; model: string; protocol: VoiceProtocol
  baseUrl: string; requestTimeoutMs: number; pricePer1000Characters: string; contractVersion: 1; adapterVersion: 1
}
const voiceSnapshotSchema = z.object({
  providerId: z.string().uuid(), provider: z.string().min(1), modelRecordId: z.string().uuid(), model: z.string().min(1),
  protocol: z.enum(['vibi_tts', 'mock_tts']), baseUrl: z.string().url(), requestTimeoutMs: z.number().int().positive(),
  pricePer1000Characters: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/), contractVersion: z.literal(VOICE_CONTRACT_VERSION), adapterVersion: z.literal(VOICE_ADAPTER_VERSION),
}).strict()
/** New work uses only the enabled voice primary; a config must match that exact model. */
export async function resolveVoiceProvider(client?: PoolClient, pinned?: VoiceProviderSnapshot, modelRecordId?: string): Promise<VoiceProviderSnapshot> {
  if (getAiConfig().killSwitch) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  const db = client ?? pool
  let selected: string
  if (pinned) {
    if (!voiceSnapshotSchema.safeParse(pinned).success) throw new AiGatewayError('AI_REQUEST_INVALID', false, 400)
    selected = pinned.modelRecordId
    if (modelRecordId && modelRecordId !== selected) throw new AiGatewayError('VOICE_CONFIG_INVALID', false, 409)
  } else {
    const { rows: [route] } = await db.query<RouteRow>("SELECT * FROM ai_capability_routes WHERE purpose='voice' AND enabled=true")
    if (!route?.primary_model_id) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
    selected = route.primary_model_id
    if (modelRecordId && selected !== modelRecordId) throw new AiGatewayError('VOICE_CONFIG_INVALID', false, 409)
  }
  const { rows: [model] } = await db.query<ModelExecution & { pricing_currency: string | null; pricing_unit: string | null; price_per_1000_characters: string | null }>(`SELECT m.*,p.id AS provider_id,p.name AS provider_name,p.protocol,p.base_url,p.enabled AS provider_enabled,p.credential_ciphertext,p.request_timeout_ms,p.max_retries
    FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=$1`, [selected])
  if (!model) throw new AiGatewayError('AI_ROUTE_UNAVAILABLE', false)
  if (!model.provider_enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (!model.enabled) throw new AiGatewayError('AI_MODEL_DISABLED', false)
  if (!model.capabilities.includes('text_to_speech') || !isVoiceProtocol(model.protocol)) throw new AiGatewayError('AI_CAPABILITY_UNSUPPORTED', false)
  if (pinned && (model.provider_id !== pinned.providerId || model.model_id !== pinned.model || model.protocol !== pinned.protocol || model.base_url !== pinned.baseUrl)) throw new AiGatewayError('VOICE_PROVIDER_CHANGED', false, 409)
  if (model.protocol !== 'mock_tts') {
    if (!model.credential_ciphertext) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
    try { decryptCredential(model.credential_ciphertext, getCredentialKeys()) } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
  }
  if (pinned) return pinned
  if (model.pricing_currency !== 'USD' || model.pricing_unit !== 'per_1000_characters' || model.price_per_1000_characters === null) throw new AiGatewayError('AI_PRICING_REQUIRED', false)
  const snapshot = voiceSnapshotSchema.safeParse({ providerId: model.provider_id, provider: model.provider_name, modelRecordId: model.id, model: model.model_id, protocol: model.protocol, baseUrl: model.base_url, requestTimeoutMs: model.request_timeout_ms, pricePer1000Characters: model.price_per_1000_characters, contractVersion: VOICE_CONTRACT_VERSION, adapterVersion: VOICE_ADAPTER_VERSION })
  if (!snapshot.success) throw new AiGatewayError('VOICE_PROVIDER_LIMIT', false)
  return snapshot.data
}
/** Exactly one synthesis; durable retry and settlement belong to the voice domain. */
export async function executeVoiceLine(input: { provider: VoiceProviderSnapshot; voice: VoiceConfig; text: string; signal?: AbortSignal; correlationId?: string; fetchImpl?: typeof fetch }): Promise<VoiceResult> {
  const admitted = await resolveVoiceProvider(undefined, input.provider, input.voice.modelRecordId)
  const current = await getProviderRow(admitted.providerId)
  if (getAiConfig().killSwitch || !current.enabled) throw new AiGatewayError('AI_PROVIDER_DISABLED', false)
  if (current.protocol !== admitted.protocol || current.base_url !== admitted.baseUrl) throw new AiGatewayError('VOICE_PROVIDER_CHANGED', false, 409)
  let apiKey = ''
  if (admitted.protocol !== 'mock_tts') {
    try { apiKey = current.credential_ciphertext ? decryptCredential(current.credential_ciphertext, getCredentialKeys()) : '' } catch { throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false) }
    if (!apiKey) throw new AiGatewayError('AI_CREDENTIAL_UNAVAILABLE', false)
  }
  const config = getAiConfig()
  return createVoiceAdapter({ protocol: admitted.protocol, baseUrl: admitted.baseUrl, providerId: admitted.providerId, modelRecordId: admitted.modelRecordId, modelId: admitted.model, apiKey, requestTimeoutMs: admitted.requestTimeoutMs, destinationPolicy: getDestinationPolicy() }).synthesize(input.voice, input.text, { signal: input.signal, correlationId: input.correlationId, fetchImpl: input.fetchImpl, maxRequestMs: config.maxRequestMs, maxResponseBytes: config.maxResponseBytes })
}
