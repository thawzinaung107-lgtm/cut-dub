import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { users, auditEvents, roles, userRoles } from '../../db/schema.js'
import { mediaAssets, mediaUploads, projectMedia } from '../../db/media-schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'
import { assertLocalTestStorage } from '../../server/storage/config.js'
import { getObjectStorage, getStorageConfig } from '../../server/storage/index.js'

if (config.NODE_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_test')) throw new Error('Processing API requires isolated test database')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Processing API requires isolated private storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const ids: string[] = [], keys = new Set<string>()
let app: FastifyInstance, passwordHash: string, bytes: Buffer, projectId: string, assetId: string
interface Actor { id: string; cookie: string; csrf: string; address: string }
let owner: Actor, stranger: Actor
const password = 'Processing-API-Fixture-Password-2026!'
async function actor(address: string): Promise<Actor> {
  const id = randomUUID(), email = `processing-${id}@example.test`
  ids.push(id)
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  return { id, address, cookie: response.cookies.map((item) => `${item.name}=${item.value}`).join('; '), csrf: response.cookies.find((item) => item.name === 'capdub_csrf')!.value }
}
function request(who: Actor | null, method: 'GET' | 'POST', url: string, payload?: unknown, key = randomUUID(), csrf = true) {
  return app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, remoteAddress: who?.address ?? '127.0.0.93', headers: { ...(who ? { cookie: who.cookie } : {}), ...(who && csrf ? { 'x-csrf-token': who.csrf } : {}), 'idempotency-key': key } })
}
const base = () => `/api/v1/projects/${projectId}/processing-jobs`
const body = () => ({ assetId, type: 'media_probe' })
beforeAll(async () => {
  passwordHash = await argon2.hash(password)
  bytes = await readFile(new URL('../fixtures/playable.webm', import.meta.url))
})
beforeEach(async () => {
  app = await buildServer()
  owner = await actor('127.0.0.91'); stranger = await actor('127.0.0.92')
  const project = await request(owner, 'POST', '/api/v1/projects', { title: 'Processing fixture', type: 'movie_recap' })
  expect(project.statusCode).toBe(201); projectId = project.json().project.id
  const checksum = createHash('md5').update(bytes).digest('base64')
  const upload = await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'probe.webm', mimeType: 'video/webm', size: bytes.length, checksum })
  expect(upload.statusCode).toBe(201)
  const session = upload.json(); assetId = session.assetId
  const [row] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, session.id))
  const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, assetId))
  keys.add(row.stagingKey); keys.add(asset.finalKey)
  const signed = await request(owner, 'POST', `/api/v1/media/uploads/${session.id}/url`, { checksum })
  const stored = await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(bytes) })
  expect(stored.ok).toBe(true)
  expect((await request(owner, 'POST', `/api/v1/media/uploads/${session.id}/complete`, {})).statusCode).toBe(200)
})
afterEach(async () => {
  for (const key of keys) await storage.delete(key)
  keys.clear()
  await app.close()
  // Fixture-only deletion in a guarded, isolated database; no customer records.
  for (const id of ids) await pool.query('delete from processing_jobs where owner_id=$1', [id])
  const assets = await db.select({ id: mediaAssets.id }).from(mediaAssets).where(inArray(mediaAssets.ownerId, ids))
  if (assets.length) await db.delete(projectMedia).where(inArray(projectMedia.assetId, assets.map((asset) => asset.id)))
  await db.delete(mediaUploads).where(inArray(mediaUploads.ownerId, ids))
  await db.delete(mediaAssets).where(inArray(mediaAssets.ownerId, ids))
  await db.delete(auditEvents).where(inArray(auditEvents.userId, ids))
  await db.delete(users).where(inArray(users.id, ids)); ids.length = 0
})
afterAll(async () => { await pool.end() })

describe('owner-private processing HTTP boundary', () => {
  it('requires authentication and CSRF for creation', async () => {
    expect((await request(null, 'POST', base(), body())).statusCode).toBe(401)
    expect((await request(owner, 'POST', base(), body(), randomUUID(), false)).statusCode).toBe(403)
    expect((await request(null, 'GET', base())).statusCode).toBe(401)
  })
  it('persists an idempotent request and hides infrastructure identifiers', async () => {
    const key = randomUUID()
    const first = await request(owner, 'POST', base(), body(), key)
    expect(first.statusCode).toBe(201)
    const replay = await request(owner, 'POST', base(), body(), key)
    expect(replay.statusCode).toBe(201)
    expect(replay.json().job.id).toBe(first.json().job.id)
    const listing = await request(owner, 'GET', base())
    expect(listing.json().jobs).toHaveLength(1)
    const status = await request(owner, 'GET', `/api/v1/processing-jobs/${first.json().job.id}`)
    expect(status.json().job).toMatchObject({ status: 'queued', assetId, type: 'media_probe', progress: 0 })
    for (const secret of ['queueJobId', 'queue_job_id', 'final/', 'leaseToken', 'redis://', 'STORAGE_SECRET']) expect(JSON.stringify(status.json())).not.toContain(secret)
  })
  it('rejects foreign project and every foreign job read or mutation including administrator roles', async () => {
    const created = await request(owner, 'POST', base(), body())
    expect(created.statusCode).toBe(201)
    const id = created.json().job.id
    for (const name of ['admin', 'super_admin'] as const) {
      const [role] = await db.select().from(roles).where(eq(roles.name, name))
      await db.insert(userRoles).values({ userId: stranger.id, roleId: role.id }).onConflictDoNothing()
    }
    expect((await request(stranger, 'POST', base(), body())).statusCode).toBe(404)
    expect((await request(stranger, 'GET', base())).statusCode).toBe(404)
    for (const suffix of ['', '/results']) expect((await request(stranger, 'GET', `/api/v1/processing-jobs/${id}${suffix}`)).statusCode).toBe(404)
    for (const suffix of ['/cancel', '/retry']) expect((await request(stranger, 'POST', `/api/v1/processing-jobs/${id}${suffix}`, {})).statusCode).toBe(404)
    expect((await request(owner, 'GET', `/api/v1/processing-jobs/${randomUUID()}`)).statusCode).toBe(404)
  })
  it('rejects unlinked foreign, unfinished and deleted assets', async () => {
    const foreignProject = await request(stranger, 'POST', '/api/v1/projects', { title: 'Other', type: 'movie_recap' })
    expect((await request(stranger, 'POST', `/api/v1/projects/${foreignProject.json().project.id}/processing-jobs`, body())).statusCode).toBe(404)
    await db.update(mediaAssets).set({ uploadStatus: 'uploading' }).where(eq(mediaAssets.id, assetId))
    expect((await request(owner, 'POST', base(), body())).statusCode).toBe(409)
    await db.update(mediaAssets).set({ uploadStatus: 'complete', deletedAt: new Date() }).where(eq(mediaAssets.id, assetId))
    expect((await request(owner, 'POST', base(), body())).statusCode).toBe(404)
  })
  it('rejects arbitrary paths, arguments, ownership and unknown job types', async () => {
    for (const malicious of [{ ...body(), ownerId: stranger.id }, { ...body(), path: '/etc/passwd' }, { ...body(), args: ['-i', 'https://example.test'] }, { assetId, type: 'transcode' }]) {
      expect((await request(owner, 'POST', base(), malicious)).statusCode).toBe(400)
    }
    expect((await request(owner, 'GET', `${base()}?pageSize=1000`)).statusCode).toBe(400)
    expect((await request(owner, 'POST', base(), body(), 'not-a-uuid')).statusCode).toBe(400)
  })
  it('serializes competing requests to one active job per account', async () => {
    const outcomes = await Promise.all([request(owner, 'POST', base(), body()), request(owner, 'POST', base(), body())])
    expect(outcomes.map((response) => response.statusCode).sort()).toEqual([201, 409])
    const job = outcomes.find((response) => response.statusCode === 201)!.json().job
    expect((await request(owner, 'POST', `/api/v1/processing-jobs/${job.id}/cancel`, {})).json().job.status).toBe('cancelled')
    expect((await request(owner, 'POST', base(), body())).statusCode).toBe(201)
  })
  it('keeps terminal cancellation idempotent and disallows retrying cancelled jobs', async () => {
    const created = await request(owner, 'POST', base(), body())
    const id = created.json().job.id
    for (let attempt = 0; attempt < 2; attempt++) expect((await request(owner, 'POST', `/api/v1/processing-jobs/${id}/cancel`, {})).json().job.status).toBe('cancelled')
    expect((await request(owner, 'POST', `/api/v1/processing-jobs/${id}/retry`, {})).statusCode).toBe(409)
    const row = await pool.query('select count(*)::int as count from processing_artifacts where job_id=$1', [id])
    expect(row.rows[0].count).toBe(0)
  })
  it('rejects an idempotency key reused for a different source', async () => {
    const key = randomUUID()
    expect((await request(owner, 'POST', base(), body(), key)).statusCode).toBe(201)
    const [linked] = await db.select().from(projectMedia).where(and(eq(projectMedia.projectId, projectId), eq(projectMedia.assetId, assetId)))
    expect(linked.assetId).toBe(assetId)
    expect((await request(owner, 'POST', base(), { assetId: randomUUID(), type: 'media_probe' }, key)).statusCode).toBe(409)
  })
})
