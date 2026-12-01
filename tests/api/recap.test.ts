import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { buildServer } from '../../server/app.js'
import { hashToken } from '../../server/auth/crypto.js'
import { processRecapRun } from '../../server/recap/worker.js'
import { recapFixture, recapBody, removeRecapFixture } from '../recap/fixtures.js'
import type { TranslationFixture } from '../translation/fixtures.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Recap HTTP tests require isolated _test database')
let app: FastifyInstance, f: TranslationFixture
const owner = randomUUID(), stranger = randomUUID(), token = randomUUID(), foreignToken = randomUUID(), csrf = randomUUID()
const cookie = `capdub_session=${token}; capdub_csrf=${csrf}`, foreignCookie = `capdub_session=${foreignToken}; capdub_csrf=${csrf}`
beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  for (const [id, session] of [[owner, token], [stranger, foreignToken]]) {
    await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [id, `recap-api-${id}@example.test`])
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [id, hashToken(session)])
    await pool.query("INSERT INTO roles(name) VALUES('super_admin') ON CONFLICT DO NOTHING")
    await pool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE name='super_admin'", [id])
  }
  f = await recapFixture(owner); app = await buildServer()
})
afterAll(async () => { await app?.close(); await removeRecapFixture(owner); await pool.query('DELETE FROM users WHERE id=$1', [stranger]); await pool.end() })

describe('owner-scoped recap HTTP workflow', () => {
  it('requires auth, CSRF, explicit consent, a job key and valid closed options', async () => {
    const url = `/api/v1/projects/${f.projectId}/recaps`, payload = recapBody(f)
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url, headers: { cookie, 'idempotency-key': randomUUID() }, payload })).statusCode).toBe(403)
    const headers = { cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }
    for (const body of [{ ...payload, consent: false }, { ...payload, style: 'unbounded' }, { ...payload, length: 'unbounded' }]) {
      const result = await app.inject({ method: 'POST', url, headers, payload: body })
      expect(result.statusCode).toBe(400); expect(result.json().error).toBe('INVALID_RECAP_REQUEST')
    }
    expect((await app.inject({ method: 'POST', url, headers: { cookie, 'x-csrf-token': csrf }, payload })).statusCode).toBe(400)
  })
  it('creates, lists, polls, revises, fences stale edits and exports selected script paragraphs', async () => {
    const projectPath = `/api/v1/projects/${f.projectId}/recaps`, headers = { cookie, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }, payload = recapBody(f)
    const preview = await app.inject({ method: 'GET', url: `${projectPath}/provider-preview`, headers: { cookie } })
    expect(preview.json().provider).toMatchObject({ providerId: f.providerId, protocol: 'mock' })
    const created = await app.inject({ method: 'POST', url: projectPath, headers, payload })
    expect(created.statusCode).toBe(201)
    const id = created.json().run.id, path = `/api/v1/recaps/${id}`
    expect((await app.inject({ method: 'POST', url: projectPath, headers, payload })).json().run.id).toBe(id)
    await processRecapRun({ runId: id, generation: 1 })
    expect((await app.inject({ method: 'GET', url: `${path}/progress`, headers: { cookie } })).json().run.state).toBe('completed')
    const listing = await app.inject({ method: 'GET', url: `${projectPath}?sourceKind=transcript&sourceRunId=${f.transcriptRunId}`, headers: { cookie } })
    expect(listing.json().runs.map((r: { id: string }) => r.id)).toContain(id)
    const original = (await app.inject({ method: 'GET', url: `${path}/lines?version=1&pageSize=1`, headers: { cookie } })).json()
    const changed = await app.inject({ method: 'PATCH', url: `${path}/lines`, headers, payload: { op: 'text', lineId: original.lines[0].id, text: 'Manual narration', expectedVersion: 1 } })
    expect(changed.statusCode).toBe(200); expect(changed.json().version).toMatchObject({ version: 2, provenance: 'manual', createdBy: owner })
    const conflict = await app.inject({ method: 'PATCH', url: `${path}/lines`, headers, payload: { op: 'delete', lineId: original.lines[0].id, expectedVersion: 1 } })
    expect(conflict.statusCode).toBe(409); expect(conflict.json().error).toBe('RECAP_VERSION_CONFLICT')
    const exported = await app.inject({ method: 'GET', url: `${path}/export?version=2`, headers: { cookie } })
    expect(exported.statusCode).toBe(200); expect(exported.headers['content-type']).toContain('text/plain'); expect(exported.headers['content-disposition']).toContain('.txt'); expect(exported.body).toContain('Manual narration')
    const draft = await app.inject({ method: 'GET', url: `${path}/export?version=1`, headers: { cookie } })
    expect(draft.body).toContain('MOCK_RECAP'); expect(draft.body).not.toContain('Manual narration')
    for (const suffix of ['', '/lines', '/versions', '/export']) expect((await app.inject({ method: 'GET', url: `${path}${suffix}`, headers: { cookie: foreignCookie } })).statusCode).toBe(404)
    for (const action of ['cancel', 'retry']) expect((await app.inject({ method: 'POST', url: `${path}/${action}`, headers: { cookie: foreignCookie, 'x-csrf-token': csrf }, payload: {} })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PATCH', url: `${path}/lines`, headers: { cookie: foreignCookie, 'x-csrf-token': csrf }, payload: { op: 'delete', lineId: original.lines[0].id, expectedVersion: 2 } })).statusCode).toBe(404)
    const run = (await app.inject({ method: 'GET', url: path, headers: { cookie } })).json()
    expect(JSON.stringify(run)).not.toMatch(/baseUrl|credential|lease_token|execution_key|object_key/)
  })
})
