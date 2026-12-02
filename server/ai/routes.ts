import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { ZodError } from 'zod'
import { z } from 'zod'
import { aiCapabilityImplemented, aiPurposeSchema, CAPABILITIES, IMPLEMENTED_CAPABILITIES, IMPLEMENTED_PROTOCOLS, IMPLEMENTED_TRANSCRIPTION_PROTOCOLS, VOICE_PROTOCOLS, isVoiceProtocol, isTranscriptionProtocol, type AiCapability, type AiProtocol, type AiPurpose } from '../../shared/ai.js'
import { requireAuth, requireCsrf, requireRole } from '../auth/routes.js'
import { pool } from '../../db/client.js'
import {
  AiAdminError, clearProviderCredential, createModel, createProvider, deleteModel, deleteProvider,
  listModels, listProviders, listRoutes, setProviderCredential, setRoute, updateModel, updateProvider,
  listVoiceConfigs, createVoiceConfig, updateVoiceConfig, deleteVoiceConfig,
} from './service.js'
import { testConnection } from './connection-test.js'
import { PROTOCOL_CAPABILITIES } from './config.js'
import { AiGatewayError, generateText, routePreview } from './gateway.js'

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const providerParams = z.object({ id: uuid }).strict()
const modelParams = z.object({ id: uuid }).strict()
const routeQuery = z.object({ purpose: aiPurposeSchema }).strict()
const emptyBody = z.object({}).strict()

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new AiAdminError(400, 'INVALID_AI_REQUEST')
  return result.data
}

export async function registerAiRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: 'INVALID_AI_REQUEST' })
    if (error instanceof AiAdminError) return reply.code(error.status).send({ error: error.code })
    if (error instanceof AiGatewayError) { if (error.status === 503) reply.header('retry-after', '2'); return reply.code(error.status).send({ error: error.code }) }
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_AI_REQUEST' })
    request.log.error({ code: 'AI_INTERNAL_ERROR' }, 'AI request failed')
    return reply.code(500).send({ error: 'AI_INTERNAL_ERROR' })
  })
  const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `ai:${request.ip}` } }
  // Provider administration is Super Admin only: admins cannot read or mutate credentials.
  const adminRead = { bodyLimit: 16384, preHandler: [requireAuth, requireRole('super_admin')], config }
  const adminWrite = { bodyLimit: 16384, preHandler: [requireAuth, requireCsrf, requireRole('super_admin')], config }
  const gatewayCall = { bodyLimit: 262144, preHandler: [requireAuth, requireCsrf], config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `ai-gateway:${request.ip}` } } }
  const base = '/api/v1/admin/ai'

  // Honest capability catalogue: the UI must be able to say "interface only", never imply support.
  // Dedicated text, transcription and synthesis adapters are reported by their protocol family.
  app.get(`${base}/catalogue`, adminRead, async () => ({
    protocols: (Object.keys(PROTOCOL_CAPABILITIES) as AiProtocol[]).map((protocol) => ({
      protocol,
      implemented: IMPLEMENTED_PROTOCOLS.includes(protocol) || IMPLEMENTED_TRANSCRIPTION_PROTOCOLS.includes(protocol) || (VOICE_PROTOCOLS as readonly string[]).includes(protocol),
      capabilities: PROTOCOL_CAPABILITIES[protocol],
      family: isVoiceProtocol(protocol) ? 'text_to_speech' : isTranscriptionProtocol(protocol) ? 'speech_to_text' : 'text_generation',
    })),
    capabilities: (CAPABILITIES as readonly AiCapability[]).map((capability) => ({ capability, implemented: aiCapabilityImplemented(capability) })),
    implementedCapabilities: IMPLEMENTED_CAPABILITIES,
  }))
  app.get(`${base}/providers`, adminRead, async () => ({ providers: await listProviders() }))
  app.post(`${base}/providers`, adminWrite, async (request, reply) => reply.code(201).send({ provider: await createProvider(request.user!.id, request.body) }))
  app.patch(`${base}/providers/:id`, adminWrite, async (request) => ({ provider: await updateProvider(request.user!.id, parse(providerParams, request.params).id, request.body) }))
  app.put(`${base}/providers/:id/credential`, adminWrite, async (request) => ({ provider: await setProviderCredential(request.user!.id, parse(providerParams, request.params).id, request.body) }))
  app.delete(`${base}/providers/:id/credential`, adminWrite, async (request) => { parse(emptyBody, request.body ?? {}); return { provider: await clearProviderCredential(request.user!.id, parse(providerParams, request.params).id) } })
  app.delete(`${base}/providers/:id`, adminWrite, async (request, reply) => { parse(emptyBody, request.body ?? {}); await deleteProvider(request.user!.id, parse(providerParams, request.params).id); return reply.code(204).send() })
  app.post(`${base}/providers/:id/test`, adminWrite, async (request) => { parse(emptyBody, request.body ?? {}); return { result: await testConnection(request.user!.id, parse(providerParams, request.params).id) } })
  app.get(`${base}/providers/:id/health`, adminRead, async (request) => {
    const id = parse(providerParams, request.params).id
    const { rows } = await pool.query<{ result: string; kind: string; latency_ms: number | null; model_count: number | null; created_at: Date }>('SELECT result,kind,latency_ms,model_count,created_at FROM ai_provider_health_checks WHERE provider_id=$1 ORDER BY created_at DESC LIMIT 20', [id])
    return { checks: rows.map((row) => ({ result: row.result, kind: row.kind, latencyMs: row.latency_ms, modelCount: row.model_count, checkedAt: row.created_at.toISOString() })) }
  })

  app.get(`${base}/models`, adminRead, async (request) => {
    const query = z.object({ providerId: uuid.optional() }).strict().safeParse(request.query)
    return { models: await listModels(query.success ? query.data.providerId : undefined) }
  })
  app.post(`${base}/providers/:id/models`, adminWrite, async (request, reply) => reply.code(201).send({ model: await createModel(request.user!.id, parse(providerParams, request.params).id, request.body) }))
  app.patch(`${base}/models/:id`, adminWrite, async (request) => ({ model: await updateModel(request.user!.id, parse(modelParams, request.params).id, request.body) }))
  app.delete(`${base}/models/:id`, adminWrite, async (request, reply) => { parse(emptyBody, request.body ?? {}); await deleteModel(request.user!.id, parse(modelParams, request.params).id); return reply.code(204).send() })

  app.get(`${base}/voices`, adminRead, async () => ({ voices: await listVoiceConfigs() }))
  app.post(`${base}/voices`, adminWrite, async (request, reply) => reply.code(201).send({ voice: await createVoiceConfig(request.user!.id, request.body) }))
  app.patch(`${base}/voices/:id`, adminWrite, async (request) => ({ voice: await updateVoiceConfig(request.user!.id, parse(modelParams, request.params).id, request.body) }))
  app.delete(`${base}/voices/:id`, adminWrite, async (request, reply) => { parse(emptyBody, request.body ?? {}); await deleteVoiceConfig(request.user!.id, parse(modelParams, request.params).id); return reply.code(204).send() })

  app.get(`${base}/routes`, adminRead, async () => ({ routes: await listRoutes() }))
  app.put(`${base}/routes`, adminWrite, async (request) => ({ route: await setRoute(request.user!.id, request.body) }))
  app.get(`${base}/routes/preview`, adminRead, async (request) => {
    const { purpose } = parse(routeQuery, request.query)
    return { purpose, candidates: await routePreview(purpose as AiPurpose) }
  })
  app.get(`${base}/usage`, adminRead, async (request) => {
    const query = z.object({ window: z.enum(['24h', '7d', '30d']).default('24h') }).strict().safeParse(request.query)
    const window = query.success ? query.data.window : '24h'
    const hours = window === '24h' ? 24 : window === '7d' ? 168 : 720
    const { rows } = await pool.query<{ purpose: string; requests: string; input_tokens: string; output_tokens: string; characters: string; cost: string | null }>(`SELECT purpose,count(*)::text AS requests,coalesce(sum(input_tokens),0)::text AS input_tokens,coalesce(sum(output_tokens),0)::text AS output_tokens,coalesce(sum(characters),0)::text AS characters,coalesce(sum(estimated_cost_micros),0)::text AS cost FROM ai_request_usage WHERE created_at >= now()-($1::int * interval '1 hour') GROUP BY purpose ORDER BY purpose`, [hours])
    const total = rows.reduce((sum, row) => sum + BigInt(row.cost ?? '0'), 0n)
    const requests = rows.reduce((sum, row) => sum + Number(row.requests), 0)
    const inputTokens = rows.reduce((sum, row) => sum + Number(row.input_tokens), 0)
    const outputTokens = rows.reduce((sum, row) => sum + Number(row.output_tokens), 0)
    return { window, requests, inputTokens, outputTokens, characters: rows.reduce((sum, row) => sum + Number(row.characters), 0), estimatedCostUsd: microsToUsd(total), byPurpose: rows.map((row) => ({ purpose: row.purpose, requests: Number(row.requests), estimatedCostUsd: microsToUsd(BigInt(row.cost ?? '0')) })) }
  })

  // Gateway execution surface. Phase 4A implements text and structured output only; other
  // capabilities reject with AI_CAPABILITY_NOT_IMPLEMENTED rather than returning fake data.
  app.post('/api/v1/ai/generate', gatewayCall, async (request) => {
    const controller = new AbortController()
    const abort = () => controller.abort(new Error('client_disconnected'))
    request.raw.once('close', abort)
    try { return { result: await generateText(request.user!.id, request.body, controller.signal) } }
    finally { request.raw.off('close', abort) }
  })
}

function microsToUsd(micros: bigint): string {
  const whole = micros / 1_000_000n
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0')
  return `${whole}.${fraction}`
}
