import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { buildServer } from '../../server/app.js'
import { hashToken } from '../../server/auth/crypto.js'
import { processTranslationRun } from '../../server/translation/worker.js'
import { translationFixture, removeTranslationFixture, type TranslationFixture } from '../translation/fixtures.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Translation API tests require _test database')
let app: FastifyInstance, f: TranslationFixture
const owner = randomUUID(), stranger = randomUUID(), token = randomUUID(), foreignToken = randomUUID(), csrf = randomUUID()
const cookie = `capdub_session=${token}; capdub_csrf=${csrf}`
const foreignCookie = `capdub_session=${foreignToken}; capdub_csrf=${csrf}`
beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  for (const [id, session] of [[owner, token], [stranger, foreignToken]]) {
    await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [id, `translation-api-${id}@example.test`])
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [id, hashToken(session)])
    await pool.query("INSERT INTO user_profiles(user_id,display_name) VALUES($1,'Translation API tester')", [id])
    await pool.query("INSERT INTO roles(name) VALUES('super_admin') ON CONFLICT DO NOTHING")
    await pool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE name='super_admin'", [id])
  }
  f = await translationFixture(owner)
  app = await buildServer()
})
afterAll(async () => { await app?.close(); await removeTranslationFixture(owner); await pool.query('DELETE FROM users WHERE id=$1', [stranger]); await pool.end() })

describe('owner-private authenticated translation HTTP workflow', () => {
  it('requires authentication, CSRF and real provider consent', async () => {
    const path = `/api/v1/projects/${f.projectId}/translations`
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401)
    const payload = { transcriptRunId: f.transcriptRunId, sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my', expectedProviderId: f.providerId, consent: true }
    expect((await app.inject({ method: 'POST', url: path, headers: { cookie, 'idempotency-key': randomUUID() }, payload })).statusCode).toBe(403)
    const invalid = await app.inject({ method: 'POST', url: path, headers: { cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }, payload: { ...payload, consent: false } })
    expect(invalid.statusCode).toBe(400); expect(invalid.json()).toEqual({ error: 'INVALID_TRANSLATION_REQUEST' })
  })
  it('creates, polls, edits a new revision and downloads the selected subtitles', async () => {
    const projectPath = `/api/v1/projects/${f.projectId}/translations`
    const preview = await app.inject({ method: 'GET', url: `${projectPath}/provider-preview`, headers: { cookie } })
    expect(preview.statusCode).toBe(200); expect(preview.json().provider).toMatchObject({ providerId: f.providerId, protocol: 'mock' })
    const headers = { cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }
    const payload = { transcriptRunId: f.transcriptRunId, sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my', expectedProviderId: f.providerId, consent: true }
    const response = await app.inject({ method: 'POST', url: projectPath, headers, payload })
    expect(response.statusCode).toBe(201)
    const id = response.json().run.id, path = `/api/v1/translations/${id}`
    expect((await app.inject({ method: 'POST', url: projectPath, headers, payload })).json().run.id).toBe(id)
    await processTranslationRun({ runId: id, generation: 1 })
    const result = await app.inject({ method: 'GET', url: path, headers: { cookie } })
    expect(result.json().run).toMatchObject({ state: 'completed', sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my' })
    const segments = (await app.inject({ method: 'GET', url: `${path}/segments?version=1`, headers: { cookie } })).json()
    const edit = await app.inject({ method: 'PATCH', url: `${path}/segments/${segments.segments[0].id}`, headers, payload: { text: 'ဘာသာပြန် ပြင်ဆင်မှု', expectedVersion: 1 } })
    expect(edit.statusCode).toBe(200); expect(edit.json().version.version).toBe(2)
    const conflict = await app.inject({ method: 'PATCH', url: `${path}/segments/${segments.segments[0].id}`, headers, payload: { text: 'stale', expectedVersion: 1 } })
    expect(conflict.statusCode).toBe(409); expect(conflict.json().error).toBe('TRANSLATION_SEGMENT_CONFLICT')
    const download = await app.inject({ method: 'GET', url: `${path}/export?format=srt&version=2`, headers: { cookie } })
    expect(download.statusCode).toBe(200); expect(download.headers['content-disposition']).toContain('attachment'); expect(download.body).toContain('ဘာသာပြန် ပြင်ဆင်မှု')
    const original = await app.inject({ method: 'GET', url: `${path}/export?format=vtt&version=1`, headers: { cookie } })
    expect(original.body).toMatch(/^WEBVTT/); expect(original.body).not.toContain('ဘာသာပြန် ပြင်ဆင်မှု')
    for (const suffix of ['', '/segments', '/versions', '/export?format=srt']) expect((await app.inject({ method: 'GET', url: `${path}${suffix}`, headers: { cookie: foreignCookie } })).statusCode).toBe(404)
    expect(JSON.stringify(result.json())).not.toMatch(/baseUrl|credential|lease_token|execution_key|object_key/)
  })
})
