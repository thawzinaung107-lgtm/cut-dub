import { z } from 'zod'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import {
  AI_MODEL_ID_LIMITS, AI_NAME_LIMITS, PROVIDER_BASE_URL_LIMITS, PROTOCOL_CAPABILITIES,
} from './config.js'
import {
  CAPABILITIES, aiCapabilitySchema, aiProtocolSchema, aiPurposeCapability, aiPurposeSchema, isTranslationProtocol, isRecapProtocol, isVoiceProtocol,
  type AiCapability, type AiModelDto, type AiProviderDto, type AiProtocol, type AiRouteDto, type ProviderHealth,
} from '../../shared/ai.js'
import { CredentialError, credentialMask, decryptCredential, encryptCredential, getCredentialKeys } from './credentials.js'
import { voiceConfigSchema, type VoiceConfig } from '../../shared/voice.js'

export class AiAdminError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 503, public readonly code: string) { super(code); this.name = 'AiAdminError' }
}

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const baseUrlSchema = z.string().trim().min(PROVIDER_BASE_URL_LIMITS.minLength).max(PROVIDER_BASE_URL_LIMITS.maxLength)
const nameSchema = z.string().trim().min(AI_NAME_LIMITS.minLength).max(AI_NAME_LIMITS.maxLength)
const modelIdSchema = z.string().trim().min(AI_MODEL_ID_LIMITS.minLength).max(AI_MODEL_ID_LIMITS.maxLength).regex(/^[A-Za-z0-9._:\-/]{1,200}$/)
const moneySchema = z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/)

export const providerCreateSchema = z.object({
  name: nameSchema, providerType: z.string().trim().min(1).max(60).default('openai_compatible'),
  protocol: aiProtocolSchema, baseUrl: baseUrlSchema,
  apiKey: z.string().min(1).max(4096).optional(),
  enabled: z.boolean().default(false),
  connectTimeoutMs: z.number().int().min(1000).max(30_000).default(5000),
  requestTimeoutMs: z.number().int().min(1000).max(600_000).default(60_000),
  maxRetries: z.number().int().min(0).max(5).default(2),
}).strict()
export const providerUpdateSchema = z.object({
  name: nameSchema.optional(), providerType: z.string().trim().min(1).max(60).optional(),
  protocol: aiProtocolSchema.optional(), baseUrl: baseUrlSchema.optional(), enabled: z.boolean().optional(),
  connectTimeoutMs: z.number().int().min(1000).max(30_000).optional(),
  requestTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'empty update' })
export const credentialSchema = z.object({ apiKey: z.string().min(1).max(4096) }).strict()
export const modelCreateSchema = z.object({
  modelId: modelIdSchema, displayName: nameSchema,
  capabilities: z.array(aiCapabilitySchema).max(8).default([]),
  contextWindow: z.number().int().positive().max(50_000_000).nullable().default(null), maxOutputTokens: z.number().int().positive().max(50_000_000).nullable().default(null),
  inputCostPerMillion: moneySchema.nullable().default(null), outputCostPerMillion: moneySchema.nullable().default(null), pricingCurrency: z.string().regex(/^[A-Z]{3}$/).nullable().default(null),
  pricingUnit: z.enum(['per_million_tokens', 'per_audio_minute', 'per_audio_second', 'per_request', 'per_1000_characters']).nullable().default(null), audioCostPerMinute: moneySchema.nullable().default(null),
  pricePer1000Characters: moneySchema.nullable().default(null),
  supportedLanguages: z.array(z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/)).max(256).nullable().default(null), supportedAudioFormats: z.array(z.string().trim().min(1).max(32)).max(32).nullable().default(null),
  maxAudioBytes: z.number().int().positive().safe().nullable().default(null), maxAudioSeconds: z.number().int().positive().nullable().default(null), timestampGranularity: z.enum(['none', 'segment', 'word', 'character']).nullable().default(null),
  supportsLanguageDetection: z.boolean().default(false), supportsDiarization: z.boolean().default(false), priority: z.number().int().min(0).max(1000).default(100), enabled: z.boolean().default(false),
}).strict()
const modelUpdateShape = Object.fromEntries(Object.entries(modelCreateSchema.shape).map(([key,schema]) => [key,(schema instanceof z.ZodDefault ? schema.removeDefault() : schema).optional()])) as unknown as { [K in keyof typeof modelCreateSchema.shape]: z.ZodOptional<(typeof modelCreateSchema.shape)[K]> }
export const modelUpdateSchema = z.object(modelUpdateShape).strict().refine((value) => Object.keys(value).length > 0, { message: 'empty update' })
export const routeSchema = z.object({
  purpose: aiPurposeSchema, primaryModelId: uuid.nullable(), fallbackModelId: uuid.nullable().default(null), fallbackAuthorized: z.boolean().default(false), enabled: z.boolean().default(true),
}).strict()

interface ProviderRow {
  id: string; name: string; provider_type: string; protocol: AiProtocol
  base_url: string; enabled: boolean; credential_ciphertext: string | null; credential_mask: string | null; credential_version: number
  credential_updated_at: Date | null; connect_timeout_ms: number; request_timeout_ms: number; max_retries: number
  health: ProviderHealth; health_checked_at: Date | null; created_at: Date; updated_at: Date; model_count?: string
}
interface ModelRow {
  id: string; provider_id: string; model_id: string; display_name: string; capabilities: AiCapability[]; context_window: number | null; max_output_tokens: number | null; enabled: boolean
  input_cost_per_million: string | null; output_cost_per_million: string | null; pricing_currency: string | null; pricing_unit: AiModelDto['pricingUnit']; audio_cost_per_minute: string | null
  price_per_1000_characters: string | null
  supported_languages: string[] | null; supported_audio_formats: string[] | null; max_audio_bytes: string | number | null; max_audio_seconds: number | null; timestamp_granularity: AiModelDto['timestampGranularity']
  supports_language_detection: boolean; supports_diarization: boolean; priority: number; created_at: Date; updated_at: Date
}
const iso = (value: Date | null) => value?.toISOString() ?? null

function providerDto(row: ProviderRow): AiProviderDto {
  return {
    id: row.id, name: row.name, providerType: row.provider_type, protocol: row.protocol, baseUrl: row.base_url, enabled: row.enabled,
    credentialMask: row.credential_mask, credentialUpdatedAt: iso(row.credential_updated_at), credentialVersion: row.credential_version,
    connectTimeoutMs: row.connect_timeout_ms, requestTimeoutMs: row.request_timeout_ms, maxRetries: row.max_retries,
    health: row.health, healthCheckedAt: iso(row.health_checked_at), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    modelCount: Number(row.model_count ?? 0),
  }
}
function modelDto(row: ModelRow): AiModelDto {
  return {
    id: row.id, providerId: row.provider_id, modelId: row.model_id, displayName: row.display_name, capabilities: row.capabilities,
    contextWindow: row.context_window, maxOutputTokens: row.max_output_tokens, enabled: row.enabled,
    inputCostPerMillion: row.input_cost_per_million, outputCostPerMillion: row.output_cost_per_million, pricingCurrency: row.pricing_currency,
    pricingUnit: row.pricing_unit, audioCostPerMinute: row.audio_cost_per_minute, supportedLanguages: row.supported_languages, supportedAudioFormats: row.supported_audio_formats,
    pricePer1000Characters: row.price_per_1000_characters,
    maxAudioBytes: row.max_audio_bytes === null ? null : Number(row.max_audio_bytes), maxAudioSeconds: row.max_audio_seconds, timestampGranularity: row.timestamp_granularity,
    supportsLanguageDetection: row.supports_language_detection, supportsDiarization: row.supports_diarization, priority: row.priority, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  }
}
 

async function tx<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '500ms'")
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === '23505') throw new AiAdminError(409, 'AI_PROVIDER_NAME_CONFLICT')
    if (code === '55P03' || code === '40P01') throw new AiAdminError(503, 'AI_BUSY')
    if (error instanceof CredentialError) throw new AiAdminError(503, 'AI_CREDENTIAL_KEY_INVALID')
    throw error
  } finally { client.release() }
}

async function audit(client: PoolClient, providerId: string | null, modelId: string | null, actorId: string | null, event: string, detail: Record<string, unknown> | null = null) {
  await client.query('INSERT INTO ai_provider_audit_events(provider_id,model_id,actor_id,event_type,detail) VALUES($1,$2,$3,$4,$5)', [providerId, modelId, actorId, event, detail ? JSON.stringify(detail) : null])
}

/**
 * Validate the base URL shape only. Plain HTTP is accepted for loopback hosts so an operator can
 * point at an internal development endpoint, but every outbound request still passes the SSRF
 * policy, which blocks loopback unless `AI_INTERNAL_ALLOWLIST` names that exact host:port.
 */
function validateBaseUrl(raw: string, protocol: AiProtocol) {
  void protocol
  let url: URL
  try { url = new URL(raw) } catch { throw new AiAdminError(400, 'INVALID_AI_REQUEST') }
  if (url.username || url.password || url.hash || url.search) throw new AiAdminError(400, 'INVALID_AI_REQUEST')
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new AiAdminError(400, 'INVALID_AI_REQUEST')
  if (url.pathname !== '/' && url.pathname !== '') throw new AiAdminError(400, 'INVALID_AI_REQUEST')
  return url
}

export async function listProviders(): Promise<AiProviderDto[]> {
  const { rows } = await pool.query<ProviderRow>(`SELECT p.*,(SELECT count(*) FROM ai_models m WHERE m.provider_id=p.id)::text AS model_count FROM ai_providers p ORDER BY p.name`)
  return rows.map(providerDto)
}

export async function getProviderRow(id: string): Promise<ProviderRow> {
  const { rows: [row] } = await pool.query<ProviderRow>('SELECT * FROM ai_providers WHERE id=$1', [id])
  if (!row) throw new AiAdminError(404, 'AI_PROVIDER_NOT_FOUND')
  return row
}

export async function createProvider(actorId: string, body: unknown): Promise<AiProviderDto> {
  const input = providerCreateSchema.parse(body)
  validateBaseUrl(input.baseUrl, input.protocol)
  return tx(async (client) => {
    let ciphertext: string | null = null, mask: string | null = null, keyId: string | null = null
    if (input.apiKey) { const keys = getCredentialKeys(); ciphertext = encryptCredential(input.apiKey, keys); mask = credentialMask(input.apiKey); keyId = keys.activeKeyId }
    const { rows: [row] } = await client.query<ProviderRow>(`INSERT INTO ai_providers(name,provider_type,protocol,base_url,enabled,credential_ciphertext,credential_mask,credential_key_id,credential_version,credential_updated_at,connect_timeout_ms,request_timeout_ms,max_retries,health,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`, [input.name, input.providerType, input.protocol, input.baseUrl, input.enabled, ciphertext, mask, keyId, ciphertext ? 1 : 0, ciphertext ? new Date() : null, input.connectTimeoutMs, input.requestTimeoutMs, input.maxRetries, ciphertext ? 'unknown' : 'unconfigured', actorId])
    await audit(client, row.id, null, actorId, 'provider_created', { protocol: row.protocol, enabled: row.enabled, hasCredential: Boolean(ciphertext) })
    return providerDto(row)
  })
}

export async function updateProvider(actorId: string, id: string, body: unknown): Promise<AiProviderDto> {
  const input = providerUpdateSchema.parse(body)
  return tx(async (client) => {
    const current = await lockedProvider(client, id)
    if (input.protocol && !isTranslationProtocol(input.protocol)) {
      const { rows } = await client.query<{ id: string }>("SELECT id FROM ai_models WHERE provider_id=$1 AND 'translation'=ANY(capabilities) LIMIT 1", [id])
      if (rows.length) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
    }
    if (input.protocol && !isVoiceProtocol(input.protocol)) {
      const { rows } = await client.query("SELECT id FROM ai_models WHERE provider_id=$1 AND 'text_to_speech'=ANY(capabilities) LIMIT 1", [id])
      if (rows.length) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
    }
    if (input.baseUrl) validateBaseUrl(input.baseUrl, input.protocol ?? current.protocol)
    const fields: string[] = [], values: unknown[] = []
    const set = (column: string, value: unknown) => { values.push(value); fields.push(`${column}=$${values.length}`) }
    if (input.name !== undefined) set('name', input.name)
    if (input.providerType !== undefined) set('provider_type', input.providerType)
    if (input.protocol !== undefined) set('protocol', input.protocol)
    if (input.baseUrl !== undefined) { set('base_url', input.baseUrl); set('health', 'unknown') }
    if (input.enabled !== undefined) set('enabled', input.enabled)
    if (input.connectTimeoutMs !== undefined) set('connect_timeout_ms', input.connectTimeoutMs)
    if (input.requestTimeoutMs !== undefined) set('request_timeout_ms', input.requestTimeoutMs)
    if (input.maxRetries !== undefined) set('max_retries', input.maxRetries)
    values.push(id)
    const { rows: [row] } = await client.query<ProviderRow>(`UPDATE ai_providers SET ${fields.join(',')},updated_at=now() WHERE id=$${values.length} RETURNING *`, values)
    const event = input.enabled === undefined ? 'provider_updated' : input.enabled ? 'provider_enabled' : 'provider_disabled'
    await audit(client, id, null, actorId, event, { fields: Object.keys(input) })
    return providerDto(row)
  })
}

async function lockedProvider(client: PoolClient, id: string): Promise<ProviderRow> {
  const { rows: [row] } = await client.query<ProviderRow>('SELECT * FROM ai_providers WHERE id=$1 FOR UPDATE', [id])
  if (!row) throw new AiAdminError(404, 'AI_PROVIDER_NOT_FOUND')
  return row
}

export async function setProviderCredential(actorId: string, id: string, body: unknown): Promise<AiProviderDto> {
  const { apiKey } = credentialSchema.parse(body)
  return tx(async (client) => {
    const current = await lockedProvider(client, id)
    const keys = getCredentialKeys()
    const ciphertext = encryptCredential(apiKey, keys)
    const { rows: [row] } = await client.query<ProviderRow>(`UPDATE ai_providers SET credential_ciphertext=$2,credential_mask=$3,credential_key_id=$4,credential_version=credential_version+1,credential_updated_at=now(),health='unknown',updated_at=now() WHERE id=$1 RETURNING *`, [id, ciphertext, credentialMask(apiKey), keys.activeKeyId])
    await audit(client, id, null, actorId, current.credential_ciphertext ? 'credential_replaced' : 'credential_set', { version: row.credential_version, keyId: keys.activeKeyId })
    return providerDto(row)
  })
}

export async function clearProviderCredential(actorId: string, id: string): Promise<AiProviderDto> {
  return tx(async (client) => {
    await lockedProvider(client, id)
    const { rows: [row] } = await client.query<ProviderRow>("UPDATE ai_providers SET credential_ciphertext=NULL,credential_mask=NULL,credential_key_id=NULL,credential_version=credential_version+1,credential_updated_at=now(),health='unconfigured',updated_at=now() WHERE id=$1 RETURNING *", [id])
    await audit(client, id, null, actorId, 'credential_cleared', { version: row.credential_version })
    return providerDto(row)
  })
}

export async function deleteProvider(actorId: string, id: string): Promise<void> {
  await tx(async (client) => {
    await lockedProvider(client, id)
    await client.query('UPDATE ai_capability_routes SET primary_model_id=NULL WHERE primary_model_id IN (SELECT id FROM ai_models WHERE provider_id=$1)', [id])
    await client.query('UPDATE ai_capability_routes SET fallback_model_id=NULL,fallback_authorized=false WHERE fallback_model_id IN (SELECT id FROM ai_models WHERE provider_id=$1)', [id])
    await client.query('DELETE FROM ai_providers WHERE id=$1', [id])
    await audit(client, null, null, actorId, 'provider_deleted', { providerId: id })
  })
}

/** Decrypted credential for backend execution only; never returned by any HTTP surface. */
export async function providerCredential(id: string): Promise<string | null> {
  const row = await getProviderRow(id)
  if (!row.credential_ciphertext) return null
  try { return decryptCredential(row.credential_ciphertext, getCredentialKeys()) } catch { throw new AiAdminError(503, 'AI_CREDENTIAL_UNAVAILABLE') }
}

export async function listModels(providerId?: string): Promise<AiModelDto[]> {
  const { rows } = providerId
    ? await pool.query<ModelRow>('SELECT * FROM ai_models WHERE provider_id=$1 ORDER BY priority,model_id', [providerId])
    : await pool.query<ModelRow>('SELECT * FROM ai_models ORDER BY priority,model_id')
  return rows.map(modelDto)
}

export async function createModel(actorId: string, providerId: string, body: unknown): Promise<AiModelDto> {
  const input = modelCreateSchema.parse(body)
  validateCapabilitiesForProtocol(input.capabilities)
  return tx(async (client) => {
    const provider = await lockedProvider(client, providerId)
    validateCapabilitiesForProtocol(input.capabilities, provider.protocol)
    const { rows: [row] } = await client.query<ModelRow>(`INSERT INTO ai_models(provider_id,model_id,display_name,capabilities,context_window,max_output_tokens,input_cost_per_million,output_cost_per_million,pricing_currency,pricing_unit,audio_cost_per_minute,supported_languages,supported_audio_formats,max_audio_bytes,max_audio_seconds,timestamp_granularity,supports_language_detection,supports_diarization,priority,enabled,price_per_1000_characters)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`, [providerId, input.modelId, input.displayName, input.capabilities, input.contextWindow, input.maxOutputTokens, input.inputCostPerMillion, input.outputCostPerMillion, input.pricingCurrency, input.pricingUnit, input.audioCostPerMinute, input.supportedLanguages, input.supportedAudioFormats, input.maxAudioBytes, input.maxAudioSeconds, input.timestampGranularity, input.supportsLanguageDetection, input.supportsDiarization, input.priority, input.enabled, input.pricePer1000Characters])
    await audit(client, providerId, row.id, actorId, 'model_created', { modelId: row.model_id, capabilities: row.capabilities })
    return modelDto(row)
  })
}

/** Capabilities must be ones the configured protocol can actually execute; nothing is implied. */
export function validateCapabilitiesForProtocol(capabilities: AiCapability[], protocol?: AiProtocol) {
  if (!capabilities.length) return
  for (const capability of capabilities) if (!CAPABILITIES.includes(capability)) throw new AiAdminError(400, 'INVALID_AI_REQUEST')
  if (capabilities.includes('translation') && protocol !== undefined && !isTranslationProtocol(protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  if (capabilities.includes('recap') && protocol !== undefined && !isRecapProtocol(protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  if (capabilities.includes('text_to_speech') && protocol !== undefined && !isVoiceProtocol(protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
}

export async function updateModel(actorId: string, modelRecordId: string, body: unknown): Promise<AiModelDto> {
  const input = modelUpdateSchema.parse(body)
  if (input.capabilities) validateCapabilitiesForProtocol(input.capabilities)
  return tx(async (client) => {
    const { rows: [current] } = await client.query<ModelRow>('SELECT * FROM ai_models WHERE id=$1 FOR UPDATE', [modelRecordId])
    if (!current) throw new AiAdminError(404, 'AI_MODEL_NOT_FOUND')
    const provider = await lockedProvider(client, current.provider_id)
    validateCapabilitiesForProtocol(input.capabilities ?? current.capabilities, provider.protocol)
    const fields: string[] = [], values: unknown[] = []
    const set = (column: string, value: unknown) => { values.push(value); fields.push(`${column}=$${values.length}`) }
    for (const [key, column] of [['modelId', 'model_id'], ['displayName', 'display_name'], ['capabilities', 'capabilities'], ['contextWindow', 'context_window'], ['maxOutputTokens', 'max_output_tokens'], ['inputCostPerMillion', 'input_cost_per_million'], ['outputCostPerMillion', 'output_cost_per_million'], ['pricingCurrency', 'pricing_currency'], ['pricingUnit', 'pricing_unit'], ['audioCostPerMinute', 'audio_cost_per_minute'], ['supportedLanguages', 'supported_languages'], ['supportedAudioFormats', 'supported_audio_formats'], ['maxAudioBytes', 'max_audio_bytes'], ['maxAudioSeconds', 'max_audio_seconds'], ['timestampGranularity', 'timestamp_granularity'], ['supportsLanguageDetection', 'supports_language_detection'], ['supportsDiarization', 'supports_diarization'], ['priority', 'priority'], ['enabled', 'enabled']] as const) {
      if (input[key] !== undefined) set(column, input[key])
    }
    if (input.pricePer1000Characters !== undefined) set('price_per_1000_characters', input.pricePer1000Characters)
    values.push(modelRecordId)
    const { rows: [row] } = await client.query<ModelRow>(`UPDATE ai_models SET ${fields.join(',')},updated_at=now() WHERE id=$${values.length} RETURNING *`, values)
    await audit(client, current.provider_id, row.id, actorId, 'model_updated', { fields: Object.keys(input) })
    return modelDto(row)
  })
}

export async function deleteModel(actorId: string, modelRecordId: string): Promise<void> {
  await tx(async (client) => {
    const { rows: [current] } = await client.query<ModelRow>('SELECT * FROM ai_models WHERE id=$1 FOR UPDATE', [modelRecordId])
    if (!current) throw new AiAdminError(404, 'AI_MODEL_NOT_FOUND')
    await client.query('UPDATE ai_capability_routes SET primary_model_id=NULL WHERE primary_model_id=$1', [modelRecordId])
    await client.query('UPDATE ai_capability_routes SET fallback_model_id=NULL,fallback_authorized=false WHERE fallback_model_id=$1', [modelRecordId])
    await client.query('DELETE FROM ai_models WHERE id=$1', [modelRecordId])
    await audit(client, current.provider_id, null, actorId, 'model_deleted', { modelId: current.model_id })
  })
}

export async function listRoutes(): Promise<AiRouteDto[]> {
  const { rows } = await pool.query<{ id: string; purpose: AiRouteDto['purpose']; capability: AiCapability; primary_model_id: string | null; fallback_model_id: string | null; fallback_authorized: boolean; enabled: boolean; updated_at: Date }>('SELECT * FROM ai_capability_routes ORDER BY purpose')
  return rows.map((row) => ({ id: row.id, purpose: row.purpose, capability: row.capability, primaryModelId: row.primary_model_id, fallbackModelId: row.fallback_model_id, fallbackAuthorized: row.fallback_authorized, enabled: row.enabled, updatedAt: row.updated_at.toISOString() }))
}

export async function setRoute(actorId: string, body: unknown): Promise<AiRouteDto> {
  const input = routeSchema.parse(body)
  const capability = aiPurposeCapability[input.purpose]
  return tx(async (client) => {
    if (input.primaryModelId) await assertModelCapability(client, input.primaryModelId, capability)
    if (input.fallbackModelId) await assertModelCapability(client, input.fallbackModelId, capability)
    if (input.fallbackModelId && !input.fallbackAuthorized) throw new AiAdminError(400, 'INVALID_AI_REQUEST')
    const { rows: [row] } = await client.query<{ id: string; purpose: AiRouteDto['purpose']; capability: AiCapability; primary_model_id: string | null; fallback_model_id: string | null; fallback_authorized: boolean; enabled: boolean; updated_at: Date }>(`INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,fallback_model_id,fallback_authorized,enabled)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(purpose) DO UPDATE SET capability=EXCLUDED.capability,primary_model_id=EXCLUDED.primary_model_id,fallback_model_id=EXCLUDED.fallback_model_id,fallback_authorized=EXCLUDED.fallback_authorized,enabled=EXCLUDED.enabled,updated_at=now() RETURNING *`, [input.purpose, capability, input.primaryModelId, input.fallbackModelId, input.fallbackAuthorized, input.enabled])
    await audit(client, null, input.primaryModelId ?? null, actorId, 'route_updated', { purpose: input.purpose, capability, hasFallback: Boolean(input.fallbackModelId) })
    return { id: row.id, purpose: row.purpose, capability: row.capability, primaryModelId: row.primary_model_id, fallbackModelId: row.fallback_model_id, fallbackAuthorized: row.fallback_authorized, enabled: row.enabled, updatedAt: row.updated_at.toISOString() }
  })
}

async function assertModelCapability(client: PoolClient, modelRecordId: string, capability: AiCapability) {
  const { rows: [model] } = await client.query<{ capabilities: AiCapability[]; protocol: AiProtocol }>('SELECT m.capabilities,p.protocol FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=$1', [modelRecordId])
  if (!model) throw new AiAdminError(404, 'AI_MODEL_NOT_FOUND')
  if (!model.capabilities.includes(capability)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  if (capability === 'translation' && !isTranslationProtocol(model.protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  if (capability === 'recap' && !isRecapProtocol(model.protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  if (capability === 'text_to_speech' && !isVoiceProtocol(model.protocol)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
  // Routing never claims a capability the protocol cannot execute.
  if (PROTOCOL_CAPABILITIES[model.protocol].length && !PROTOCOL_CAPABILITIES[model.protocol].includes(capability)) throw new AiAdminError(400, 'AI_CAPABILITY_UNSUPPORTED')
}

interface VoiceConfigRow {
  id: string; provider_id: string; model_record_id: string; voice_id: string; display_name: string; language: string; model_id: string; language_code: string; settings: Record<string, number>; enabled: boolean
}
function voiceConfigDto(row: VoiceConfigRow): VoiceConfig {
  return { id: row.id, providerId: row.provider_id, modelRecordId: row.model_record_id, voiceId: row.voice_id, displayName: row.display_name, language: row.language, modelId: row.model_id, languageCode: row.language_code, settings: row.settings, enabled: row.enabled }
}
export async function listVoiceConfigs(): Promise<VoiceConfig[]> {
  const { rows } = await pool.query<VoiceConfigRow>('SELECT * FROM ai_voice_configs ORDER BY display_name,id')
  return rows.map(voiceConfigDto)
}
async function assertVoiceConfigModel(client: PoolClient, input: z.infer<typeof voiceConfigSchema>): Promise<string> {
  const { rows: [model] } = await client.query<ModelRow & { protocol: AiProtocol }>('SELECT m.*,p.protocol FROM ai_models m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=$1 FOR SHARE OF m,p', [input.modelRecordId])
  if (!model) throw new AiAdminError(404, 'AI_MODEL_NOT_FOUND')
  if (!isVoiceProtocol(model.protocol) || !model.capabilities.includes('text_to_speech') || model.model_id !== input.modelId) throw new AiAdminError(400, 'VOICE_CONFIG_INVALID')
  if (input.voiceId === '.' || input.voiceId === '..' || /[\/?#\\%]/.test(input.voiceId)) throw new AiAdminError(400, 'VOICE_CONFIG_INVALID')
  return model.provider_id
}
export async function createVoiceConfig(actorId: string, body: unknown): Promise<VoiceConfig> {
  const input = voiceConfigSchema.parse(body)
  return tx(async (client) => {
    const providerId = await assertVoiceConfigModel(client, input)
    const { rows: [row] } = await client.query<VoiceConfigRow>(`INSERT INTO ai_voice_configs(provider_id,model_record_id,voice_id,display_name,language,model_id,language_code,settings,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [providerId, input.modelRecordId, input.voiceId, input.displayName, input.language, input.modelId, input.languageCode, JSON.stringify(input.settings), input.enabled])
    await audit(client, providerId, input.modelRecordId, actorId, 'voice_config_created', { voiceConfigId: row.id })
    return voiceConfigDto(row)
  })
}
export async function updateVoiceConfig(actorId: string, id: string, body: unknown): Promise<VoiceConfig> {
  const changes = voiceConfigSchema.partial().extend({ settings: z.record(z.string(), z.number().min(0).max(1)).optional(), enabled: z.boolean().optional() }).strict().refine((input) => Object.keys(input).length > 0).parse(body)
  return tx(async (client) => {
    const { rows: [current] } = await client.query<VoiceConfigRow>('SELECT * FROM ai_voice_configs WHERE id=$1 FOR UPDATE', [id])
    if (!current) throw new AiAdminError(404, 'VOICE_NOT_FOUND')
    const { id: _id, providerId: _providerId, ...config } = voiceConfigDto(current)
    const input = voiceConfigSchema.parse({ ...config, ...changes })
    const providerId = await assertVoiceConfigModel(client, input)
    const { rows: [row] } = await client.query<VoiceConfigRow>(`UPDATE ai_voice_configs SET provider_id=$2,model_record_id=$3,voice_id=$4,display_name=$5,language=$6,model_id=$7,language_code=$8,settings=$9,enabled=$10,updated_at=now() WHERE id=$1 RETURNING *`, [id, providerId, input.modelRecordId, input.voiceId, input.displayName, input.language, input.modelId, input.languageCode, JSON.stringify(input.settings), input.enabled])
    await audit(client, providerId, input.modelRecordId, actorId, 'voice_config_updated', { voiceConfigId: id, fields: Object.keys(changes) })
    return voiceConfigDto(row)
  })
}
export async function deleteVoiceConfig(actorId: string, id: string): Promise<void> {
  await tx(async (client) => {
    const { rows: [row] } = await client.query<VoiceConfigRow>('DELETE FROM ai_voice_configs WHERE id=$1 RETURNING *', [id])
    if (!row) throw new AiAdminError(404, 'VOICE_NOT_FOUND')
    await audit(client, row.provider_id, row.model_record_id, actorId, 'voice_config_deleted', { voiceConfigId: id })
  })
}
