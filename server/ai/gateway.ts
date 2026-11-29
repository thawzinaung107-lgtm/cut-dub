import { pool } from '../../db/client.js'
import {
  aiGenerateRequestSchema, aiGenerateResultSchema, aiPurposeCapability, formatUsd,
  type AiGenerateRequest, type AiGenerateResult, type AiProtocol, type AiPurpose, type AiUsage,
} from '../../shared/ai.js'
import { getAiConfig } from './config.js'
import { adapterFor, AiAdapterError, newCorrelationId, type AdapterContext } from './adapters.js'
import { getDestinationPolicy } from './destination.js'
import { getProviderRow } from './service.js'
import { CredentialError, decryptCredential, getCredentialKeys } from './credentials.js'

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
  if (aiPurposeCapability[request.purpose] === 'speech_to_text') throw new AiGatewayError('AI_CAPABILITY_NOT_IMPLEMENTED', false, 503)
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
