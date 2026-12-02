import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { buildServer } from '../../server/app.js'
import { hashToken } from '../../server/auth/crypto.js'
import { assertLocalTestStorage } from '../../server/storage/config.js'
import { getStorageConfig } from '../../server/storage/index.js'
import { processVoiceRun } from '../../server/voice/worker.js'
import type { VoiceRun, VoiceVersion } from '../../shared/voice.js'
import { voiceFixture, voiceBody, removeVoiceFixture, type VoiceFixture } from '../voice/fixtures.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Voice HTTP tests require an isolated _test database')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Voice HTTP tests require explicit private local test storage')
assertLocalTestStorage(storageConfig)

const owner = randomUUID(), stranger = randomUUID(), token = randomUUID(), foreignToken = randomUUID(), csrf = randomUUID()
const cookie = `capdub_session=${token}; capdub_csrf=${csrf}`, foreignCookie = `capdub_session=${foreignToken}; capdub_csrf=${csrf}`
const readHeaders = { cookie }, writeHeaders = { cookie, 'x-csrf-token': csrf }
const adminReadHeaders = { cookie: foreignCookie }, adminWriteHeaders = { cookie: foreignCookie, 'x-csrf-token': csrf }
let app: FastifyInstance, f: VoiceFixture, runId: string, original: VoiceVersion
let address = 10, remoteAddress: string
const captionBodies = new Map<'srt' | 'vtt', string>()
const projectPath = () => `/api/v1/projects/${f.projectId}/voice-runs`
const runPath = () => `/api/v1/voice-runs/${runId}`
function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string> = readHeaders, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers, payload, remoteAddress })
}
async function drain(id: string) {
  for (let n = 0; n < 30; n++) {
    const { rows: [run] } = await pool.query('SELECT state,dispatch_generation FROM voice_runs WHERE id=$1', [id])
    if (run.state !== 'queued') return
    await pool.query('UPDATE voice_runs SET available_at=now() WHERE id=$1', [id])
    await processVoiceRun({ runId: id, generation: run.dispatch_generation })
  }
  throw new Error('Synthetic voice HTTP run did not settle')
}
function timestamp(us: number, separator: ',' | '.') {
  const ms = Math.floor(us / 1000)
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}${separator}${String(ms % 1000).padStart(3, '0')}`
}
async function signedAudio(url: string, headers = readHeaders, disposition: 'inline' | 'attachment' = 'attachment') {
  const response = await request('GET', url, headers)
  expect(response.statusCode).toBe(200)
  const body = response.json(), signed = new URL(body.url)
  expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/)
  expect(signed.searchParams.get('response-content-disposition')).toBe(disposition)
  expect(signed.searchParams.get('response-content-type')).toMatch(/^audio\//)
  expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now())
  expect(Object.keys(body).sort()).toEqual(['expiresAt', 'url'])
  return signed
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  for (const [id, session] of [[owner, token], [stranger, foreignToken]]) {
    await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [id, `voice-api-${id}@example.test`])
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [id, hashToken(session)])
  }
  // A super-admin is still a stranger to the ordinary owner's voice runs and artifacts.
  await pool.query("INSERT INTO roles(name) VALUES('super_admin') ON CONFLICT DO NOTHING")
  await pool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE name='super_admin'", [stranger])
  f = await voiceFixture(owner, 2)
  app = await buildServer()
}, 60000)
beforeEach(() => { remoteAddress = `127.0.0.${address++}` })
afterAll(async () => {
  await app?.close()
  try {
    await removeVoiceFixture(stranger)
    await removeVoiceFixture(owner)
  } finally { await pool.end() }
}, 60000)

describe('owner-scoped synthetic voice HTTP workflow', () => {
  it('requires authentication, CSRF, explicit provider consent and UUID idempotency headers', async () => {
    const url = projectPath(), payload = voiceBody(f), headers = { ...writeHeaders, 'idempotency-key': randomUUID() }
    expect((await request('GET', '/api/v1/voices', {})).statusCode).toBe(401)
    expect((await request('GET', url, {})).statusCode).toBe(401)
    expect((await request('POST', url, {}, payload)).statusCode).toBe(401)
    expect((await request('POST', url, { ...readHeaders, 'idempotency-key': randomUUID() }, payload)).statusCode).toBe(403)
    expect((await request('POST', url, { ...headers, 'x-csrf-token': randomUUID() }, payload)).statusCode).toBe(403)
    const { consent: _consent, ...withoutConsent } = payload
    for (const invalid of [withoutConsent, { ...payload, consent: false }, { ...payload, voiceConfigId: 'invalid' }, { ...payload, unexpected: true }]) {
      const response = await request('POST', url, headers, invalid)
      expect(response.statusCode).toBe(400)
      expect(response.json().error).toBe('INVALID_VOICE_REQUEST')
    }
    for (const headers of [writeHeaders, { ...writeHeaders, 'idempotency-key': 'invalid' }]) {
      const response = await request('POST', url, headers, payload)
      expect(response.statusCode).toBe(400)
      expect(response.json().error).toBe('INVALID_VOICE_REQUEST')
    }
    const changedProvider = await request('POST', url, headers, { ...payload, expectedProviderId: randomUUID() })
    expect(changedProvider.statusCode).toBe(409)
    expect(changedProvider.json().error).toBe('VOICE_PROVIDER_CHANGED')
    const unready = await request('POST', url, headers, { ...payload, scriptVersionId: randomUUID() })
    expect(unready.statusCode).toBe(409)
    expect(unready.json().error).toBe('VOICE_SOURCE_UNREADY')
    for (const query of ['page=0', 'pageSize=101', 'recapRunId=invalid', 'unknown=true']) expect((await request('GET', `${url}?${query}`)).statusCode).toBe(400)
  })

  it('creates idempotently, lists and polls a pinned script, and exposes measured versions, lines, audio and captions', async () => {
    const voices = await request('GET', '/api/v1/voices')
    expect(voices.statusCode).toBe(200)
    expect(voices.json().voices).toContainEqual(expect.objectContaining({ id: f.voiceId, providerId: f.voiceProviderId, modelRecordId: f.voiceModelId }))
    const headers = { ...writeHeaders, 'idempotency-key': randomUUID() }, payload = voiceBody(f)
    const created = await request('POST', projectPath(), headers, payload)
    expect(created.statusCode).toBe(201)
    const run = created.json().run as VoiceRun
    runId = run.id
    expect(run).toMatchObject({ projectId: f.projectId, recapRunId: f.recapRunId, scriptVersionId: f.scriptVersionId, state: 'queued', synthetic: true, activeVersion: null, lineCount: 2, completedLines: 0 })
    expect((await request('POST', projectPath(), headers, payload)).json().run.id).toBe(runId)
    const alias = await request('POST', projectPath(), { ...writeHeaders, 'idempotency-key': randomUUID() }, payload)
    expect(alias.statusCode).toBe(201)
    expect(alias.json().run.id).toBe(runId)
    const conflict = await request('POST', projectPath(), headers, { ...payload, voiceConfigId: randomUUID() })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().error).toBe('IDEMPOTENCY_CONFLICT')
    for (const suffix of ['/timeline', '/lines', '/audio', '/export?format=srt']) {
      const pending = await request('GET', `${runPath()}${suffix}`)
      expect(pending.statusCode).toBe(409)
      expect(pending.json().error).toBe('VOICE_SOURCE_UNREADY')
    }
    expect((await request('GET', `${runPath()}/versions`)).json().versions).toEqual([])
    await drain(runId)
    for (const suffix of ['', '/progress']) {
      const response = await request('GET', `${runPath()}${suffix}`)
      expect(response.statusCode).toBe(200)
      expect(response.json().run).toMatchObject({ state: 'completed', progress: 100, completedLines: 2, activeVersion: 1, synthetic: true })
      expect(JSON.stringify(response.json())).not.toMatch(/baseUrl|credential|lease_token|execution_key|object_key|provider_snapshot/)
    }
    const listing = await request('GET', `${projectPath()}?recapRunId=${f.recapRunId}&page=1&pageSize=10`)
    expect(listing.statusCode).toBe(200)
    expect(listing.json()).toMatchObject({ page: 1, pageSize: 10, hasMore: false })
    expect(listing.json().runs.map((r: VoiceRun) => r.id)).toContain(runId)
    expect((await request('GET', `${projectPath()}?recapRunId=${randomUUID()}`)).json().runs).toEqual([])
    const timeline = await request('GET', `${runPath()}/timeline?version=1`)
    expect(timeline.statusCode).toBe(200)
    original = timeline.json().version
    expect(original).toMatchObject({ runId, version: 1 })
    expect(original.placements).toHaveLength(2)
    for (const placement of original.placements) {
      expect(placement.synthetic).toBe(true)
      expect(placement.durationUs).toBeGreaterThan(0)
      expect(placement.endUs - placement.startUs).toBe(placement.durationUs)
    }
    expect(original.totalDurationUs).toBe(original.placements.at(-1)!.endUs)
    const combined = await signedAudio(`${runPath()}/audio?version=1`)
    const download = await fetch(combined)
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toMatch(/^audio\//)
    expect((await download.arrayBuffer()).byteLength).toBeGreaterThan(0)
    await signedAudio(`${runPath()}/audio?version=1&artifactId=${original.combinedArtifactId}`, readHeaders, 'inline')
    const lines = await request('GET', `${runPath()}/lines?version=1`)
    expect(lines.statusCode).toBe(200)
    expect(lines.json()).toEqual({ lines: original.placements, version: 1 })
    expect((await request('GET', `${runPath()}/versions`)).json().versions).toEqual([original])
    for (const placement of original.placements) for (const artifactId of [placement.rawArtifactId, placement.normalizedArtifactId]) await signedAudio(`${runPath()}/audio?version=1&artifactId=${artifactId}`, readHeaders, 'inline')
    for (const format of ['srt', 'vtt'] as const) {
      const exported = await request('GET', `${runPath()}/export?version=1&format=${format}`)
      expect(exported.statusCode).toBe(200)
      expect(exported.headers['content-type']).toContain(format === 'srt' ? 'application/x-subrip' : 'text/vtt')
      captionBodies.set(format, exported.body)
      expect(exported.headers['content-disposition']).toContain(`voice-1.${format}`)
      if (format === 'vtt') expect(exported.body).toMatch(/^WEBVTT\n/)
      for (const placement of original.placements) {
        expect(exported.body).toContain(placement.text)
        expect(exported.body).toContain(`${timestamp(placement.startUs, format === 'srt' ? ',' : '.')} --> ${timestamp(placement.endUs, format === 'srt' ? ',' : '.')}`)
      }
      expect(exported.body).not.toMatch(/ArtifactId|object_key|final\//)
    }
    for (const suffix of ['/timeline?version=0', '/lines?version=invalid', '/audio?artifactId=invalid', '/export?format=txt', '/export']) expect((await request('GET', `${runPath()}${suffix}`)).statusCode).toBe(400)
    expect((await request('GET', `${runPath()}/timeline?version=999`)).statusCode).toBe(409)
  }, 60000)

  it('keeps every owner read and mutation private even from a foreign super-admin and rejects foreign audio artifacts', async () => {
    for (const suffix of ['', '/progress', '/timeline', '/lines', '/versions', '/audio', '/export?format=srt']) {
      expect((await request('GET', `${runPath()}${suffix}`, {})).statusCode).toBe(401)
      const foreign = await request('GET', `${runPath()}${suffix}`, adminReadHeaders)
      expect(foreign.statusCode).toBe(404)
      expect(foreign.json().error).toBe('VOICE_NOT_FOUND')
    }
    expect((await request('GET', projectPath(), adminReadHeaders)).statusCode).toBe(404)
    const foreignCreate = await request('POST', projectPath(), { ...adminWriteHeaders, 'idempotency-key': randomUUID() }, voiceBody(f))
    expect(foreignCreate.statusCode).toBe(404)
    expect(foreignCreate.json().error).toBe('VOICE_NOT_FOUND')
    for (const action of ['cancel', 'retry']) expect((await request('POST', `${runPath()}/${action}`, adminWriteHeaders, {})).statusCode).toBe(404)
    expect((await request('POST', `${runPath()}/lines/${original.placements[0].lineId}/regenerate`, { ...adminWriteHeaders, 'idempotency-key': randomUUID() }, { expectedVersion: 1 })).statusCode).toBe(404)
    const preview = await request('POST', `/api/v1/voices/${f.voiceId}/preview`, adminWriteHeaders, { consent: true, expectedProviderId: f.voiceProviderId })
    expect(preview.statusCode).toBe(200)
    const foreignRunId = preview.json().run.id
    await drain(foreignRunId)
    const foreignTimeline = await request('GET', `/api/v1/voice-runs/${foreignRunId}/timeline`, adminReadHeaders)
    expect(foreignTimeline.statusCode).toBe(200)
    const foreignVersion = foreignTimeline.json().version as VoiceVersion
    await signedAudio(`/api/v1/voice-runs/${foreignRunId}/audio`, adminReadHeaders)
    expect((await request('GET', `/api/v1/voice-runs/${foreignRunId}/audio`)).statusCode).toBe(404)
    for (const artifactId of [randomUUID(), foreignVersion.combinedArtifactId, foreignVersion.placements[0].rawArtifactId, foreignVersion.placements[0].normalizedArtifactId]) {
      const denied = await request('GET', `${runPath()}/audio?artifactId=${artifactId}`)
      expect(denied.statusCode).toBe(404)
      expect(denied.json().error).toBe('VOICE_NOT_FOUND')
    }
    expect((await request('GET', `${runPath()}/audio?artifactId=${original.combinedArtifactId}`, adminReadHeaders)).statusCode).toBe(404)
  }, 60000)

  it('requires fenced and idempotent regeneration, retaining historical timelines, captions and signed audio', async () => {
    const line = original.placements[0], url = `${runPath()}/lines/${line.lineId}/regenerate`, headers = { ...writeHeaders, 'idempotency-key': randomUUID() }
    expect((await request('POST', url, readHeaders, { expectedVersion: 1 })).statusCode).toBe(403)
    expect((await request('POST', url, writeHeaders, { expectedVersion: 1 })).statusCode).toBe(400)
    expect((await request('POST', url, { ...writeHeaders, 'idempotency-key': 'invalid' }, { expectedVersion: 1 })).statusCode).toBe(400)
    for (const body of [{}, { expectedVersion: 0 }, { expectedVersion: 1, text: 'not a script edit' }]) expect((await request('POST', url, headers, body)).statusCode).toBe(400)
    const stale = await request('POST', url, headers, { expectedVersion: 2 })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error).toBe('VOICE_VERSION_CONFLICT')
    expect((await request('POST', `${runPath()}/lines/${randomUUID()}/regenerate`, headers, { expectedVersion: 1 })).statusCode).toBe(404)
    const regenerated = await request('POST', url, headers, { expectedVersion: 1 })
    expect(regenerated.statusCode).toBe(200)
    expect(regenerated.json().run).toMatchObject({ id: runId, state: 'queued', activeVersion: 1 })
    expect((await request('POST', url, headers, { expectedVersion: 1 })).json().run.id).toBe(runId)
    const conflict = await request('POST', `${runPath()}/lines/${original.placements[1].lineId}/regenerate`, headers, { expectedVersion: 1 })
    const semanticAlias = await request('POST', url, { ...writeHeaders, 'idempotency-key': randomUUID() }, { expectedVersion: 1 })
    expect(semanticAlias.statusCode).toBe(200)
    expect(semanticAlias.json().run).toMatchObject({ id: runId, state: 'queued', activeVersion: 1 })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().error).toBe('IDEMPOTENCY_CONFLICT')
    expect((await request('GET', `${runPath()}/timeline`)).json().version).toEqual(original)
    await drain(runId)
    const latest = (await request('GET', `${runPath()}/timeline`)).json().version as VoiceVersion
    expect(latest.version).toBe(2)
    expect(latest.placements[0].lineId).toBe(line.lineId)
    expect(latest.placements[0].normalizedArtifactId).not.toBe(line.normalizedArtifactId)
    expect(latest.placements[1]).toEqual(original.placements[1])
    const versions = await request('GET', `${runPath()}/versions`)
    expect(versions.json().versions.map((v: VoiceVersion) => v.version)).toEqual([2, 1])
    expect((await request('GET', `${runPath()}/timeline?version=1`)).json().version).toEqual(original)
    expect((await request('GET', `${runPath()}/lines?version=1`)).json()).toEqual({ lines: original.placements, version: 1 })
    const historical = await signedAudio(`${runPath()}/audio?version=1`), current = await signedAudio(`${runPath()}/audio?version=2`)
    expect(historical.pathname).not.toBe(current.pathname)
    await signedAudio(`${runPath()}/audio?version=1&artifactId=${line.rawArtifactId}`, readHeaders, 'inline')
    expect((await request('GET', `${runPath()}/audio?version=2&artifactId=${line.rawArtifactId}`)).statusCode).toBe(404)
    expect((await request('GET', `${runPath()}/audio?version=1&artifactId=${latest.placements[0].rawArtifactId}`)).statusCode).toBe(404)
    for (const format of ['srt', 'vtt'] as const) {
      const historicalExport = await request('GET', `${runPath()}/export?version=1&format=${format}`)
      expect(historicalExport.statusCode).toBe(200)
      expect(historicalExport.headers['content-disposition']).toContain(`voice-1.${format}`)
      expect(historicalExport.body).toContain(line.text)
      expect(historicalExport.body).toBe(captionBodies.get(format))
    }
    const completedAlias = await request('POST', url, { ...writeHeaders, 'idempotency-key': randomUUID() }, { expectedVersion: 1 })
    expect(completedAlias.statusCode).toBe(200)
    expect(completedAlias.json().run).toMatchObject({ id: runId, state: 'completed', activeVersion: 2 })
    const staleAfterCompletion = await request('POST', `${runPath()}/lines/${original.placements[1].lineId}/regenerate`, { ...writeHeaders, 'idempotency-key': randomUUID() }, { expectedVersion: 1 })
    expect(staleAfterCompletion.statusCode).toBe(409)
    expect(staleAfterCompletion.json().error).toBe('VOICE_VERSION_CONFLICT')
  }, 60000)

  it('returns retry status conflicts, retries a definitive pre-send failure and leaves completed cancellation unchanged', async () => {
    const retry = `${runPath()}/retry`, regenerate = `${runPath()}/lines/${original.placements[0].lineId}/regenerate`
    expect((await request('POST', retry, readHeaders, {})).statusCode).toBe(403)
    const notRetryable = await request('POST', retry, writeHeaders, {})
    expect(notRetryable.statusCode).toBe(409)
    expect(notRetryable.json().error).toBe('VOICE_NOT_RETRYABLE')
    const completedCancel = await request('POST', `${runPath()}/cancel`, writeHeaders, {})
    expect(completedCancel.statusCode).toBe(200)
    expect(completedCancel.json().run.state).toBe('completed')
    expect((await request('POST', regenerate, { ...writeHeaders, 'idempotency-key': randomUUID() }, { expectedVersion: 2 })).statusCode).toBe(200)
    expect((await request('POST', retry, writeHeaders, {})).statusCode).toBe(409)
    await pool.query('UPDATE ai_models SET enabled=false WHERE id=$1', [f.voiceModelId])
    try {
      await drain(runId)
      const failed = await request('GET', `${runPath()}/progress`)
      expect(failed.json().run).toMatchObject({ state: 'failed', activeVersion: 2, failure: { code: 'AI_MODEL_DISABLED', retryable: true } })
    } finally { await pool.query('UPDATE ai_models SET enabled=true WHERE id=$1', [f.voiceModelId]) }
    expect((await request('POST', retry, writeHeaders, { unexpected: true })).statusCode).toBe(400)
    const retried = await request('POST', retry, writeHeaders, {})
    expect(retried.statusCode).toBe(200)
    expect(retried.json().run).toMatchObject({ state: 'queued', failure: null, activeVersion: 2 })
    await drain(runId)
    expect((await request('GET', runPath())).json().run).toMatchObject({ state: 'completed', activeVersion: 3 })
    expect((await request('GET', `${runPath()}/timeline?version=1`)).json().version).toEqual(original)
  }, 60000)

  it('requires preview consent and CSRF, deduplicates previews and cancels queued work idempotently', async () => {
    const previewPath = `/api/v1/voices/${f.voiceId}/preview`, payload = { consent: true, expectedProviderId: f.voiceProviderId }
    expect((await request('POST', previewPath, {}, payload)).statusCode).toBe(401)
    expect((await request('POST', previewPath, readHeaders, payload)).statusCode).toBe(403)
    for (const body of [{ expectedProviderId: f.voiceProviderId }, { ...payload, consent: false }, { ...payload, unexpected: true }]) expect((await request('POST', previewPath, writeHeaders, body)).statusCode).toBe(400)
    expect((await request('POST', previewPath, writeHeaders, { ...payload, expectedProviderId: randomUUID() })).statusCode).toBe(409)
    const preview = await request('POST', previewPath, writeHeaders, payload)
    expect(preview.statusCode).toBe(200)
    const id = preview.json().run.id, path = `/api/v1/voice-runs/${id}`
    expect(preview.json().run).toMatchObject({ projectId: null, recapRunId: null, scriptVersionId: null, state: 'queued', lineCount: 1, synthetic: true })
    expect((await request('POST', previewPath, writeHeaders, payload)).json().run.id).toBe(id)
    expect((await request('POST', `${path}/cancel`, readHeaders, {})).statusCode).toBe(403)
    expect((await request('POST', `${path}/cancel`, writeHeaders, { unexpected: true })).statusCode).toBe(400)
    for (let n = 0; n < 2; n++) {
      const cancelled = await request('POST', `${path}/cancel`, writeHeaders, {})
      expect(cancelled.statusCode).toBe(200)
      expect(cancelled.json().run.state).toBe('cancelled')
    }
    await drain(id)
    expect((await request('GET', `${path}/progress`)).json().run.state).toBe('cancelled')
    const denied = await request('POST', `${path}/retry`, writeHeaders, {})
    expect(denied.statusCode).toBe(409)
    expect(denied.json().error).toBe('VOICE_NOT_RETRYABLE')
    expect((await request('GET', `${path}/audio`)).statusCode).toBe(409)
    expect((await pool.query('SELECT count(*) FROM voice_batch_attempts a JOIN voice_batches b ON b.id=a.batch_id WHERE b.run_id=$1', [id])).rows[0].count).toBe('0')
  })
})

describe('super-admin voice configuration HTTP API', () => {
  it('guards administration, validates provider/model binding, performs CRUD and persists character pricing', async () => {
    const base = '/api/v1/admin/ai', voicesPath = `${base}/voices`
    expect((await request('GET', voicesPath, {})).statusCode).toBe(401)
    expect((await request('GET', voicesPath)).statusCode).toBe(403)
    expect((await request('POST', voicesPath, writeHeaders, {})).statusCode).toBe(403)
    expect((await request('POST', voicesPath, adminReadHeaders, {})).statusCode).toBe(403)
    const providerResponse = await request('POST', `${base}/providers`, adminWriteHeaders, { name: `HTTP synthetic ${randomUUID()}`, providerType: 'synthetic', protocol: 'mock_tts', baseUrl: 'https://mock.invalid', enabled: true })
    expect(providerResponse.statusCode).toBe(201)
    const providerId = providerResponse.json().provider.id
    const modelPayload = { modelId: 'http-synthetic-tts', displayName: 'HTTP synthetic TTS', capabilities: ['text_to_speech'], enabled: true, pricingCurrency: 'USD', pricingUnit: 'per_1000_characters', pricePer1000Characters: '0.125000' }
    const modelResponse = await request('POST', `${base}/providers/${providerId}/models`, adminWriteHeaders, modelPayload)
    expect(modelResponse.statusCode).toBe(201)
    const modelId = modelResponse.json().model.id
    expect(modelResponse.json().model).toMatchObject({ providerId, pricingUnit: 'per_1000_characters', pricePer1000Characters: '0.125000' })
    for (const price of ['-1', '0.1234567']) expect((await request('PATCH', `${base}/models/${modelId}`, adminWriteHeaders, { pricePer1000Characters: price })).statusCode).toBe(400)
    expect((await request('PATCH', `${base}/models/${modelId}`, adminWriteHeaders, { pricingUnit: 'per_character' })).statusCode).toBe(400)
    const priced = await request('PATCH', `${base}/models/${modelId}`, adminWriteHeaders, { pricePer1000Characters: '0.250000' })
    expect(priced.statusCode).toBe(200)
    expect(priced.json().model).toMatchObject({ pricePer1000Characters: '0.250000', pricingUnit: 'per_1000_characters', pricingCurrency: 'USD', capabilities: ['text_to_speech'], enabled: true })
    const models = await request('GET', `${base}/models?providerId=${providerId}`, adminReadHeaders)
    expect(models.statusCode).toBe(200)
    expect(models.json().models).toContainEqual(expect.objectContaining({ id: modelId, pricingUnit: 'per_1000_characters', pricePer1000Characters: '0.250000' }))
    const payload = { modelRecordId: modelId, voiceId: 'http-tone', displayName: 'HTTP synthetic tone', language: 'my', modelId: modelPayload.modelId, languageCode: 'en', settings: { stability: 0.5 }, enabled: true }
    const invalidModel = await request('POST', voicesPath, adminWriteHeaders, { ...payload, modelRecordId: f.modelId, modelId: 'mock-translation-1' })
    expect(invalidModel.statusCode).toBe(400)
    expect(invalidModel.json().error).toBe('VOICE_CONFIG_INVALID')
    const missingModel = await request('POST', voicesPath, adminWriteHeaders, { ...payload, modelRecordId: randomUUID() })
    expect(missingModel.statusCode).toBe(404)
    expect(missingModel.json().error).toBe('AI_MODEL_NOT_FOUND')
    for (const invalid of [{ ...payload, modelId: 'mismatched-model' }, { ...payload, voiceId: '../foreign' }]) {
      const response = await request('POST', voicesPath, adminWriteHeaders, invalid)
      expect(response.statusCode).toBe(400)
      expect(response.json().error).toBe('VOICE_CONFIG_INVALID')
    }
    for (const invalid of [{ ...payload, providerId: f.voiceProviderId }, { ...payload, settings: { stability: 1.1 } }]) expect((await request('POST', voicesPath, adminWriteHeaders, invalid)).statusCode).toBe(400)
    const created = await request('POST', voicesPath, adminWriteHeaders, payload)
    expect(created.statusCode).toBe(201)
    const id = created.json().voice.id
    expect(created.json().voice).toMatchObject({ ...payload, providerId })
    expect((await request('GET', voicesPath, adminReadHeaders)).json().voices).toContainEqual(expect.objectContaining({ id, providerId, modelRecordId: modelId }))
    const invalidPatch = await request('PATCH', `${voicesPath}/${id}`, adminWriteHeaders, { modelRecordId: f.modelId, modelId: 'mock-translation-1' })
    expect(invalidPatch.statusCode).toBe(400)
    expect(invalidPatch.json().error).toBe('VOICE_CONFIG_INVALID')
    const updated = await request('PATCH', `${voicesPath}/${id}`, adminWriteHeaders, { modelRecordId: f.voiceModelId, modelId: 'synthetic-tts-v1', displayName: 'Updated tone', settings: { stability: 0.75 }, enabled: false })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().voice).toMatchObject({ id, providerId: f.voiceProviderId, modelRecordId: f.voiceModelId, modelId: 'synthetic-tts-v1', displayName: 'Updated tone', settings: { stability: 0.75 }, enabled: false })
    const renamed = await request('PATCH', `${voicesPath}/${id}`, adminWriteHeaders, { displayName: 'Renamed tone' })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().voice).toMatchObject({ providerId: f.voiceProviderId, settings: { stability: 0.75 }, enabled: false, displayName: 'Renamed tone' })
    expect((await request('GET', '/api/v1/voices')).json().voices.map((v: { id: string }) => v.id)).not.toContain(id)
    expect((await request('DELETE', `${voicesPath}/${id}`, writeHeaders, {})).statusCode).toBe(403)
    expect((await request('DELETE', `${voicesPath}/${id}`, adminReadHeaders, {})).statusCode).toBe(403)
    expect((await request('DELETE', `${voicesPath}/${id}`, adminWriteHeaders, {})).statusCode).toBe(204)
    expect((await request('GET', voicesPath, adminReadHeaders)).json().voices.map((v: { id: string }) => v.id)).not.toContain(id)
    expect((await request('PATCH', `${voicesPath}/${id}`, adminWriteHeaders, { enabled: true })).statusCode).toBe(404)
    expect((await request('DELETE', `${voicesPath}/${id}`, adminWriteHeaders, {})).statusCode).toBe(404)
    expect((await request('DELETE', `${base}/models/${modelId}`, adminWriteHeaders, {})).statusCode).toBe(204)
    expect((await request('DELETE', `${base}/providers/${providerId}`, adminWriteHeaders, {})).statusCode).toBe(204)
  })
})
