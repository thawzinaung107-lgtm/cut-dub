import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import { eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { auditEvents, roles, userRoles, users } from '../../db/schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'
import { AiGatewayError, estimateCostMicros, generateText } from '../../server/ai/gateway.js'
import { startMockProvider, type MockProvider } from './mock-provider.js'
import type { AiUsage } from '../../shared/ai.js'

if (config.NODE_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_test')) throw new Error('AI gateway tests require an isolated _test database')
if (!process.env.AI_CREDENTIAL_KEYS || !process.env.AI_CREDENTIAL_ACTIVE_KEY_ID) throw new Error('AI gateway tests require AI_CREDENTIAL_KEYS configuration')

const ids: string[] = []
const providerIds: string[] = []
let app: FastifyInstance, passwordHash: string
interface Actor { id: string; cookie: string; csrf: string; address: string; role: string }
let superAdmin: Actor, regular: Actor, admin: Actor
const password = 'AI-Gateway-Fixture-Password-2026!'

async function actor(address: string, role: string): Promise<Actor> {
  const id = randomUUID(), email = `ai-${role}-${id}@example.test`
  ids.push(id)
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  const [roleRow] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, role as 'user' | 'admin' | 'super_admin')).limit(1)
  if (!roleRow) throw new Error(`Role ${role} missing; run db:seed`)
  await db.insert(userRoles).values({ userId: id, roleId: roleRow.id })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  return { id, address, role, cookie: response.cookies.map((item) => `${item.name}=${item.value}`).join('; '), csrf: response.cookies.find((item) => item.name === 'capdub_csrf')!.value }
}
function call(who: Actor | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, withCsrf = true) {
  return app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, remoteAddress: who?.address ?? '127.0.0.150', headers: { ...(who ? { cookie: who.cookie } : {}), ...(who && withCsrf && method !== 'GET' ? { 'x-csrf-token': who.csrf } : {}) } })
}

let mock: MockProvider

beforeAll(async () => {
  passwordHash = await argon2.hash(password)
  mock = await startMockProvider()
  // The mock speaks the real OpenAI-compatible protocol over HTTP, so it must be explicitly
  // allowlisted like any internal development endpoint. This exercises the real adapter and the
  // SSRF policy rather than a short-circuiting fake.
  process.env.AI_INTERNAL_ALLOWLIST = [`127.0.0.1:${mock.port}`, process.env.AI_INTERNAL_ALLOWLIST ?? ''].filter(Boolean).join(',')
}, 60000)
afterAll(async () => { await mock?.close(); await pool.end() })
beforeEach(async () => {
  app = await buildServer()
  superAdmin = await actor('127.0.0.151', 'super_admin')
  admin = await actor('127.0.0.152', 'admin')
  regular = await actor('127.0.0.153', 'user')
})
afterEach(async () => {
  await app.close()
  // Capability routes are global singletons: leaving one behind would point a later test at a
  // provider that no longer exists, or at another run's credential.
  await pool.query("DELETE FROM ai_capability_routes WHERE purpose IN ('text_generation','structured_extraction')")
  for (const id of providerIds) await pool.query('DELETE FROM ai_providers WHERE id=$1', [id]).catch(() => undefined)
  providerIds.length = 0
  await pool.query('DELETE FROM ai_request_usage WHERE owner_id = ANY($1::uuid[])', [ids])
  await pool.query('DELETE FROM ai_provider_audit_events WHERE actor_id = ANY($1::uuid[])', [ids])
  await db.delete(auditEvents).where(inArray(auditEvents.userId, ids))
  await db.delete(userRoles).where(inArray(userRoles.userId, ids))
  await db.delete(users).where(inArray(users.id, ids))
  ids.length = 0
})

async function createMockProvider(actorRef: Actor, overrides: Record<string, unknown> = {}) {
  const response = await call(actorRef, 'POST', '/api/v1/admin/ai/providers', {
    name: `mock-${randomUUID().slice(0, 8)}`, protocol: 'openai_chat', baseUrl: mock.url, apiKey: 'test-mock-credential', enabled: true, ...overrides,
  })
  expect(response.statusCode).toBe(201)
  const providerId = response.json().provider.id as string
  providerIds.push(providerId)
  const model = await call(actorRef, 'POST', `/api/v1/admin/ai/providers/${providerId}/models`, { modelId: 'mock-chat-1', displayName: 'Mock chat', capabilities: ['text_generation', 'structured_json'], enabled: true, inputCostPerMillion: '1.000000', outputCostPerMillion: '2.000000', pricingCurrency: 'USD' })
  expect(model.statusCode).toBe(201)
  return { providerId, provider: response.json().provider, model: model.json().model }
}

describe('AI provider administration authorization', () => {
  it('rejects unauthenticated, regular-user and admin access to provider management', async () => {
    for (const who of [null, regular, admin]) {
      expect((await call(who, 'GET', '/api/v1/admin/ai/providers')).statusCode).toBe(who ? 403 : 401)
      expect((await call(who, 'POST', '/api/v1/admin/ai/providers', { name: 'x', protocol: 'mock', baseUrl: mock.url })).statusCode).toBe(who ? 403 : 401)
    }
    expect((await call(superAdmin, 'GET', '/api/v1/admin/ai/providers')).statusCode).toBe(200)
  })

  it('requires CSRF for provider mutations', async () => {
    expect((await call(superAdmin, 'POST', '/api/v1/admin/ai/providers', { name: 'csrf-test', protocol: 'mock', baseUrl: mock.url }, false)).statusCode).toBe(403)
  })

  it('never returns the full API key in any provider response', async () => {
    const { provider, providerId } = await createMockProvider(superAdmin)
    expect(provider.credentialMask).toContain('••••••')
    const listed = await call(superAdmin, 'GET', '/api/v1/admin/ai/providers')
    const serialized = JSON.stringify(listed.json())
    expect(serialized).not.toContain('test-mock-credential')
    expect(serialized).not.toContain('credential_ciphertext')
    const detail = await call(superAdmin, 'GET', `/api/v1/admin/ai/providers/${providerId}/health`)
    expect(JSON.stringify(detail.json())).not.toContain('test-mock-credential')
  })
})

describe('AI provider and model management', () => {
  it('creates, updates, disables and removes a provider with audit records', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    const updated = await call(superAdmin, 'PATCH', `/api/v1/admin/ai/providers/${providerId}`, { name: `renamed-${randomUUID().slice(0, 6)}`, enabled: false })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().provider.enabled).toBe(false)
    const events = await pool.query<{ event_type: string }>('SELECT event_type FROM ai_provider_audit_events WHERE provider_id=$1 ORDER BY id', [providerId])
    expect(events.rows.map((row) => row.event_type)).toEqual(expect.arrayContaining(['provider_created', 'provider_disabled', 'model_created']))
    expect((await call(superAdmin, 'DELETE', `/api/v1/admin/ai/providers/${providerId}`, {})).statusCode).toBe(204)
    expect((await call(superAdmin, 'GET', '/api/v1/admin/ai/providers')).json().providers.some((entry: { id: string }) => entry.id === providerId)).toBe(false)
  })

  it('rejects a duplicate provider name and an insecure or malformed base URL', async () => {
    const { provider } = await createMockProvider(superAdmin)
    expect((await call(superAdmin, 'POST', '/api/v1/admin/ai/providers', { name: provider.name, protocol: 'mock', baseUrl: mock.url })).statusCode).toBe(409)
    expect((await call(superAdmin, 'POST', '/api/v1/admin/ai/providers', { name: `bad-${randomUUID().slice(0, 6)}`, protocol: 'openai_chat', baseUrl: 'http://api.example.com' })).statusCode).toBe(400)
    expect((await call(superAdmin, 'POST', '/api/v1/admin/ai/providers', { name: `bad2-${randomUUID().slice(0, 6)}`, protocol: 'openai_chat', baseUrl: 'https://user:pw@api.example.com' })).statusCode).toBe(400)
  })

  it('rejects capabilities outside the closed vocabulary', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    const response = await call(superAdmin, 'POST', `/api/v1/admin/ai/providers/${providerId}/models`, { modelId: 'bad-model', displayName: 'Bad', capabilities: ['telepathy'], enabled: true })
    expect(response.statusCode).toBe(400)
  })

  it('rotates a credential and reports the masked hint and version', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    const replaced = await call(superAdmin, 'PUT', `/api/v1/admin/ai/providers/${providerId}/credential`, { apiKey: 'rotated-credential-value' })
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json().provider.credentialVersion).toBe(2)
    expect(replaced.json().provider.credentialMask).toBe('rot••••••alue')
    const cleared = await call(superAdmin, 'DELETE', `/api/v1/admin/ai/providers/${providerId}/credential`, {})
    expect(cleared.json().provider.credentialMask).toBeNull()
    expect(cleared.json().provider.health).toBe('unconfigured')
  })
})

describe('AI provider connection testing and routing', () => {
  it('reports a successful connectivity check without claiming inference works', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    const response = await call(superAdmin, 'POST', `/api/v1/admin/ai/providers/${providerId}/test`, {})
    expect(response.statusCode).toBe(200)
    expect(response.json().result).toMatchObject({ result: 'success', kind: 'connectivity', inferenceVerified: false })
    expect(response.json().result.modelCount).toBe(1)
  })

  it('reports invalid credentials and unsupported endpoints distinctly', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    mock.setBehaviour('invalid_credentials')
    expect((await call(superAdmin, 'POST', `/api/v1/admin/ai/providers/${providerId}/test`, {})).json().result.result).toBe('invalid_credentials')
    mock.setBehaviour('server_error')
    expect((await call(superAdmin, 'POST', `/api/v1/admin/ai/providers/${providerId}/test`, {})).json().result.result).toBe('provider_server_error')
    mock.setBehaviour('rate_limited')
    expect((await call(superAdmin, 'POST', `/api/v1/admin/ai/providers/${providerId}/test`, {})).json().result.result).toBe('rate_limited')
    mock.setBehaviour('success')
  })

  it('routes by capability, refuses an unrouted purpose and never weakens a capability', async () => {
    const { providerId } = await createMockProvider(superAdmin)
    const modelsResponse = await call(superAdmin, 'GET', `/api/v1/admin/ai/models?providerId=${providerId}`)
    if (modelsResponse.statusCode !== 200) throw new Error(`models query failed: ${modelsResponse.statusCode} ${modelsResponse.body}`)
    const models = modelsResponse.json().models
    const route = await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'text_generation', primaryModelId: models[0].id })
    expect(route.statusCode).toBe(200)
    expect((await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'transcription', primaryModelId: route.json().route.primaryModelId })).statusCode).toBe(400)
    const preview = await call(superAdmin, 'GET', '/api/v1/admin/ai/routes/preview?purpose=text_generation')
    expect(preview.json().candidates).toHaveLength(1)
    expect((await call(superAdmin, 'GET', '/api/v1/admin/ai/routes/preview?purpose=translation')).json().candidates).toHaveLength(0)
  })
})

describe('AI gateway execution with the deterministic mock provider', () => {
  async function routed(overrides: Record<string, unknown> = {}) {
    const created = await createMockProvider(superAdmin, overrides)
    await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'text_generation', primaryModelId: created.model.id })
    return created
  }

  it('returns text from the mock provider and records provider-reported usage', async () => {
    await routed()
    const response = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'hello' }] })
    expect(response.statusCode).toBe(200)
    const result = response.json().result
    expect(result.text).toContain('[MOCK_AI_OUTPUT:test-data]')
    expect(result.usage).toMatchObject({ inputTokens: 17, outputTokens: 23, cachedTokens: 5 })
    expect(result.usageSource).toBe('provider_reported')
    const usage = await pool.query('SELECT input_tokens,output_tokens,outcome FROM ai_request_usage WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 1', [superAdmin.id])
    expect(usage.rows[0]).toMatchObject({ input_tokens: 17, output_tokens: 23, outcome: 'completed' })
  })

  it('validates structured output against the request schema and rejects invalid JSON', async () => {
    const created = await routed()
    const schema = { type: 'object', properties: { answer: { type: 'string' } } }
    // Translation executes only through its durable domain, never the request/response generator.
    const unrouted = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'translation', messages: [{ role: 'user', content: 'give json' }] })
    expect(unrouted.statusCode).toBe(503)
    expect(unrouted.json().error).toBe('AI_CAPABILITY_NOT_IMPLEMENTED')
    // Route the model this test created: an unfiltered list could pick up a model from another run
    // whose credential was encrypted with a key this process does not hold.
    await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'structured_extraction', primaryModelId: created.model.id })
    const success = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'structured_extraction', messages: [{ role: 'user', content: 'give json' }], jsonSchema: schema })
    if (success.statusCode !== 200) throw new Error(`structured generate failed: ${success.statusCode} ${success.body}`)
    expect(success.statusCode).toBe(200)
    expect(success.json().result.structured).toMatchObject({ mock: true, testData: true })
  })

  it('refuses a disabled provider and an unrouted purpose instead of silently executing', async () => {
    const created = await routed()
    await call(superAdmin, 'PATCH', `/api/v1/admin/ai/providers/${created.providerId}`, { enabled: false })
    const disabled = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] })
    expect(disabled.statusCode).toBe(503)
    expect(disabled.json().error).toBe('AI_ROUTE_UNAVAILABLE')
    const unrouted = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'voice_generation', messages: [{ role: 'user', content: 'x' }] })
    expect(unrouted.statusCode).toBe(503)
  })

  it('classifies an invalid credential without retrying a billable call blindly', async () => {
    await routed()
    mock.setBehaviour('invalid_credentials')
    const before = mock.requests.length
    const response = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] })
    mock.setBehaviour('success')
    expect(response.statusCode).toBe(503)
    expect(response.json().error).toBe('AI_CREDENTIAL_INVALID')
    // A permanent error must not be retried: exactly one attempt reaches the provider.
    expect(mock.requests.length - before).toBe(1)
    const usage = await pool.query("SELECT outcome,attempts,error_code FROM ai_request_usage WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 1", [superAdmin.id])
    expect(usage.rows[0]).toMatchObject({ outcome: 'failed', error_code: 'AI_CREDENTIAL_INVALID', attempts: 1 })
  })

  it('retries a rate-limited request with backoff and records every attempt', async () => {
    await routed()
    mock.setBehaviour('rate_limited')
    const before = mock.requests.length
    const response = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] })
    mock.setBehaviour('success')
    expect(response.statusCode).toBe(429)
    expect(response.json().error).toBe('AI_RATE_LIMITED')
    expect(mock.requests.length - before).toBeGreaterThan(1)
    const usage = await pool.query('SELECT outcome,attempts FROM ai_request_usage WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 1', [superAdmin.id])
    expect(Number(usage.rows[0].attempts)).toBeGreaterThan(1)
  })

  it('rejects an oversized provider response and an unparseable body', async () => {
    await routed()
    mock.setBehaviour('oversized')
    const oversized = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] })
    expect(oversized.statusCode).toBe(503)
    expect(oversized.json().error).toBe('AI_RESPONSE_INVALID')
    mock.setBehaviour('invalid_json')
    const invalid = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] })
    expect(invalid.statusCode).toBe(503)
    expect(invalid.json().error).toBe('AI_RESPONSE_INVALID')
    mock.setBehaviour('success')
  })

  it('never leaks the API key into usage rows, audit detail or error responses', async () => {
    await routed()
    mock.setBehaviour('invalid_credentials')
    const response = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'secret-prompt-text' }] })
    mock.setBehaviour('success')
    const serialized = JSON.stringify(response.json())
    expect(serialized).not.toContain('test-mock-credential')
    expect(serialized).not.toContain('secret-prompt-text')
    const audit = await pool.query<{ detail: string | null }>('SELECT detail::text FROM ai_provider_audit_events WHERE provider_id = ANY($1::uuid[])', [providerIds])
    for (const row of audit.rows) expect(row.detail ?? '').not.toContain('test-mock-credential')
    const usage = await pool.query<Record<string, unknown>>('SELECT * FROM ai_request_usage WHERE owner_id=$1', [superAdmin.id])
    for (const row of usage.rows) expect(JSON.stringify(row)).not.toContain('secret-prompt-text')
  })

  it('rejects a prompt that exceeds the configured size before any provider call', async () => {
    await routed()
    const before = mock.requests.length
    const response = await call(superAdmin, 'POST', '/api/v1/ai/generate', { purpose: 'text_generation', messages: [{ role: 'user', content: 'x'.repeat(200_001) }] })
    expect(response.statusCode).toBe(400)
    expect(mock.requests.length - before).toBe(0)
  })

  it('does not send private data to a fallback provider unless the fallback is explicitly authorized', async () => {
    const primary = await createMockProvider(superAdmin)
    const secondary = await createMockProvider(superAdmin)
    // Storing a fallback that is not authorized is refused outright, so no request can reach it.
    expect((await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'text_generation', primaryModelId: primary.model.id, fallbackModelId: secondary.model.id, fallbackAuthorized: false })).statusCode).toBe(400)
    await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'text_generation', primaryModelId: primary.model.id })
    const preview = await call(superAdmin, 'GET', '/api/v1/admin/ai/routes/preview?purpose=text_generation')
    expect(preview.json().candidates.map((entry: { modelId: string }) => entry.modelId)).toEqual(['mock-chat-1'])
    // With authorization the candidate list exposes both, in administrator order.
    await call(superAdmin, 'PUT', '/api/v1/admin/ai/routes', { purpose: 'text_generation', primaryModelId: primary.model.id, fallbackModelId: secondary.model.id, fallbackAuthorized: true })
    expect((await call(superAdmin, 'GET', '/api/v1/admin/ai/routes/preview?purpose=text_generation')).json().candidates).toHaveLength(2)
  })
})

describe('cost estimation and usage summary', () => {
  it('computes decimal-safe micro-USD estimates and stays null without configured pricing', () => {
    const usage: AiUsage = { inputTokens: 1_000_000, outputTokens: 500_000, cachedTokens: null, audioSeconds: null, imageCount: null, requestCount: 1 }
    expect(estimateCostMicros({ input_cost_per_million: '3.000000', output_cost_per_million: '15.000000' }, usage)).toBe(10_500_000n)
    expect(estimateCostMicros({ input_cost_per_million: null, output_cost_per_million: null }, usage)).toBeNull()
    expect(estimateCostMicros({ input_cost_per_million: '0.150000', output_cost_per_million: '0.600000' }, { ...usage, inputTokens: 1234, outputTokens: 567 })).toBe(525n)
  })

  it('summarizes usage by purpose for the administrator', async () => {
    const { provider } = await createMockProvider(superAdmin)
    await pool.query(`INSERT INTO ai_request_usage(owner_id,provider_id,model_id,purpose,capability,outcome,usage_source,input_tokens,output_tokens,request_count,estimated_cost_micros,cost_basis,correlation_id)
      VALUES($1,$2,'mock-chat-1','text_generation','text_generation','completed','provider_reported',100,200,1,2500000,'configured_pricing',$3)`, [superAdmin.id, provider.id, randomUUID()])
    const summary = await call(superAdmin, 'GET', '/api/v1/admin/ai/usage?window=24h')
    expect(summary.statusCode).toBe(200)
    expect(summary.json().requests).toBeGreaterThanOrEqual(1)
    expect(summary.json().estimatedCostUsd).toMatch(/^\d+\.\d{6}$/)
  })
})

describe('gateway guards', () => {
  it('blocks execution while the kill switch is active', async () => {
    const previous = process.env.AI_KILL_SWITCH
    process.env.AI_KILL_SWITCH = 'true'
    try { await expect(generateText(null, { purpose: 'text_generation', messages: [{ role: 'user', content: 'x' }] }, new AbortController().signal)).rejects.toBeInstanceOf(AiGatewayError) }
    finally { process.env.AI_KILL_SWITCH = previous }
  })
})
