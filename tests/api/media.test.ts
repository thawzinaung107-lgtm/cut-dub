import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import { eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { auditEvents, users } from '../../db/schema.js'
import { mediaAccounts, mediaAssets, mediaUploads, projectMedia } from '../../db/media-schema.js'
import { projectDrafts, projectRevisions } from '../../db/project-schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'
import { assertLocalTestStorage } from '../../server/storage/config.js'
import { getMediaLimits, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import type { Upload } from '../../shared/media.js'

const databaseName = decodeURIComponent(new URL(config.DATABASE_URL).pathname).split('/').pop() ?? ''
if (config.NODE_ENV !== 'test' || !databaseName.endsWith('_test')) throw new Error('Media tests require an isolated _test database')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Media tests require explicit private local test storage')
assertLocalTestStorage(storageConfig)
const provider = getObjectStorage()!
const fixtureIds: string[] = []
const fixtureKeys = new Set<string>()
type Actor = { id: string; cookie: string; csrf: string; address: string }
let app: FastifyInstance, owner: Actor, stranger: Actor, projectId: string, passwordHash: string, webm: Buffer
const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('base64')
function request(actor: Actor | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, key = randomUUID(), csrf = true) {
  return app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, remoteAddress: actor?.address ?? '127.0.0.91', headers: { ...(actor ? { cookie: actor.cookie } : {}), ...(actor && csrf ? { 'x-csrf-token': actor.csrf } : {}), 'idempotency-key': key } })
}
async function fixture(address: string): Promise<Actor> {
  const id = randomUUID(), email = `media-${id}@example.test`, password = 'Media-Integration-Password-42'
  fixtureIds.push(id)
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  return { id, address, csrf: response.cookies.find((cookie) => cookie.name === 'capdub_csrf')!.value, cookie: response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') }
}
async function init(bytes: Buffer = webm, overrides: Record<string, unknown> = {}, key = randomUUID()): Promise<Upload> {
  const response = await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'original.webm', mimeType: 'video/webm', size: bytes.length, checksum: md5(bytes), ...overrides }, key)
  expect(response.statusCode).toBe(201)
  const row = response.json<Upload>()
  const [session] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, row.id))
  const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, row.assetId))
  fixtureKeys.add(session.stagingKey); fixtureKeys.add(asset.finalKey)
  return row
}
async function put(upload: Upload, bytes: Buffer) {
  const signed = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { checksum: md5(bytes) })
  expect(signed.statusCode).toBe(200)
  const result = await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(bytes) })
  expect(result.ok).toBe(true)
  return signed.json() as { url: string; headers: Record<string, string> }
}
async function finish(upload: Upload) {
  const response = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})
  expect(response.statusCode).toBe(200)
  return response.json().asset
}
beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  passwordHash = await argon2.hash('Media-Integration-Password-42', { type: argon2.argon2id })
  webm = await readFile(new URL('../fixtures/playable.webm', import.meta.url))
})
beforeEach(async () => {
  app = await buildServer()
  owner = await fixture('127.0.0.81'); stranger = await fixture('127.0.0.82')
  const project = await request(owner, 'POST', '/api/v1/projects', { title: 'Media fixture', type: 'movie_recap' })
  expect(project.statusCode).toBe(201); projectId = project.json().project.id
})
afterEach(async () => {
  // Only this suite's exact server-created keys, never bucket-wide cleanup.
  const sessions = fixtureIds.length ? await db.select().from(mediaUploads).where(inArray(mediaUploads.ownerId, fixtureIds)) : []
  for (const row of sessions) {
    fixtureKeys.add(row.stagingKey)
    if (row.providerUploadId) await provider.abortMultipart({ key: row.stagingKey, uploadId: row.providerUploadId })
  }
  for (const key of fixtureKeys) await provider.delete(key)
  fixtureKeys.clear()
  await app.close()
  if (fixtureIds.length) {
    // Restrict cleanup to explicitly created fixtures; restrictive asset relations deleted in order.
    const assets = await db.select({ id: mediaAssets.id }).from(mediaAssets).where(inArray(mediaAssets.ownerId, fixtureIds))
    if (assets.length) await db.delete(projectMedia).where(inArray(projectMedia.assetId, assets.map((asset) => asset.id)))
    await db.delete(mediaUploads).where(inArray(mediaUploads.ownerId, fixtureIds))
    await db.delete(mediaAssets).where(inArray(mediaAssets.ownerId, fixtureIds))
    await db.delete(auditEvents).where(inArray(auditEvents.userId, fixtureIds))
    await db.delete(users).where(inArray(users.id, fixtureIds)); fixtureIds.length = 0
  }
})
afterAll(async () => { await pool.end() })

describe('private real object storage media API', () => {
  it('completes a real file, replays safely, and keeps final bytes immutable under an outstanding PUT', async () => {
    const key = randomUUID(), upload = await init(webm, {}, key)
    const replay = await init(webm, {}, key)
    expect(replay.id).toBe(upload.id)
    const signed = await put(upload, webm)
    const asset = await finish(upload)
    expect(asset).toMatchObject({ uploadStatus: 'complete', validationStatus: 'pending_validation', verifiedMime: 'video/webm', width: null, duration: null })
    expect(JSON.stringify(asset)).not.toContain('final/')
    expect((await finish(upload)).id).toBe(asset.id)
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: webm.length, reservedBytes: 0, activeUploads: 0 })
    const tampered = Buffer.from(webm); tampered[100] ^= 255
    const failed = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(tampered) })
    expect(failed.ok).toBe(false)
    const late = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(webm) })
    expect(late.ok).toBe(true)
    const playback = await request(owner, 'POST', `/api/v1/media/${asset.id}/url`, { disposition: 'inline' })
    expect(playback.statusCode).toBe(200)
    const bytes = await fetch(playback.json().url)
    expect(md5(new Uint8Array(await bytes.arrayBuffer()))).toBe(md5(webm))
    const privateObject = new URL(playback.json().url); privateObject.search = ''
    expect((await fetch(privateObject)).ok).toBe(false)
    const changed = new URL(signed.url); changed.searchParams.set('X-Amz-Expires', '900')
    expect((await fetch(changed, { method: 'PUT', headers: signed.headers, body: new Uint8Array(webm) })).ok).toBe(false)
  })
  it('rejects signatures and full-file integrity without exposing URLs and retains quarantine quota', async () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>'), upload = await init(html)
    await put(upload, html)
    const result = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})
    expect(result.statusCode).toBe(409); expect(result.json()).toEqual({ error: 'MEDIA_SIGNATURE_REJECTED' })
    expect((await request(owner, 'GET', `/api/v1/media/uploads/${upload.id}`)).json()).toMatchObject({ status: 'rejected', notice: 'QUARANTINED_BYTES_RETAINED' })
    expect((await request(owner, 'POST', `/api/v1/media/${upload.assetId}/url`, { disposition: 'inline' })).statusCode).toBe(409)
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: html.length, reservedBytes: 0 })
  })
  it('enforces strict validation, authentication, CSRF and ownership on every operation', async () => {
    const upload = await init()
    const operations: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown?]> = [
      ['GET', `/api/v1/media/uploads/${upload.id}`], ['POST', `/api/v1/media/uploads/${upload.id}/url`, { checksum: md5(webm) }], ['POST', `/api/v1/media/uploads/${upload.id}/multipart`, {}], ['POST', `/api/v1/media/uploads/${upload.id}/parts/1`, { etag: 'abc' }], ['POST', `/api/v1/media/uploads/${upload.id}/complete`, {}], ['POST', `/api/v1/media/uploads/${upload.id}/abort`, {}], ['GET', `/api/v1/media/${upload.assetId}`], ['POST', `/api/v1/media/${upload.assetId}/url`, { disposition: 'inline' }], ['PATCH', `/api/v1/media/${upload.assetId}`, { displayName: 'x' }], ['DELETE', `/api/v1/media/${upload.assetId}`, {}], ['GET', `/api/v1/projects/${projectId}/media`], ['DELETE', `/api/v1/projects/${projectId}/media/${upload.assetId}`, {}],
    ]
    for (const [method, path, body] of operations) {
      expect((await request(stranger, method, path, body)).statusCode).toBe(404)
      expect((await request(null, method, path, body)).statusCode).toBe(401)
      if (method !== 'GET') expect((await request(owner, method, path, body, randomUUID(), false)).statusCode).toBe(403)
    }
    expect((await request(owner, 'GET', '/api/v1/media/not-a-uuid')).statusCode).toBe(400)
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { checksum: md5(webm), objectKey: 'arbitrary' })).statusCode).toBe(400)
    expect((await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'x.svg', mimeType: 'image/svg+xml', size: 5, checksum: md5(webm) })).statusCode).toBe(400)
  })
  it('serializes racing init idempotency, active count and quota reservations', async () => {
    const key = randomUUID(), body = { fileName: 'x.webm', mimeType: 'video/webm', size: webm.length, checksum: md5(webm) }
    const same = await Promise.all(Array.from({ length: 4 }, () => request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, body, key)))
    expect(new Set(same.map((response) => response.json().id)).size).toBe(1)
    expect((await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { ...body, fileName: 'changed.webm' }, key)).json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' })
    const other = await Promise.all(Array.from({ length: 4 }, () => request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, body)))
    expect(other.filter((response) => response.statusCode === 201)).toHaveLength(1)
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ activeUploads: 2, reservedBytes: webm.length * 2 })
    const rows = await db.select().from(mediaUploads).where(eq(mediaUploads.ownerId, owner.id))
    for (const row of rows) await request(owner, 'POST', `/api/v1/media/uploads/${row.id}/abort`, {})
    await db.update(mediaAccounts).set({ quotaBytes: webm.length, usedBytes: 0, reservedBytes: 0 }).where(eq(mediaAccounts.ownerId, owner.id))
    const quota = await Promise.all([request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, body), request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, body)])
    expect(quota.map((response) => response.statusCode).sort()).toEqual([201, 409])
  })
  it('expires explicitly and quarantines issued single PUT cancellation without claiming revocation', async () => {
    const upload = await init(); await put(upload, webm)
    await db.update(mediaUploads).set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 3600000) }).where(eq(mediaUploads.id, upload.id))
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})).json()).toEqual({ error: 'UPLOAD_EXPIRED' })
    const aborted = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/abort`, {})
    expect(aborted.json()).toMatchObject({ status: 'aborted', notice: 'QUARANTINED_BYTES_RETAINED' })
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: webm.length, reservedBytes: 0, activeUploads: 0 })
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/abort`, {})).json()).toMatchObject({ status: 'aborted' })
  })
  it('uploads actual multipart bytes, fixes checksums, reconciles remote parts and completes exactly', async () => {
    const limits = getMediaLimits(), bytes = Buffer.alloc(limits.multipartThreshold + 123)
    webm.copy(bytes)
    const upload = await init(bytes)
    expect(upload.mode).toBe('multipart')
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/multipart`, {})).statusCode).toBe(200)
    for (let number = 1; number <= upload.partCount; number++) {
      const body = bytes.subarray((number - 1) * upload.partSize, Math.min(number * upload.partSize, bytes.length))
      const signed = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { partNumber: number, checksum: md5(body) })
      expect(signed.statusCode).toBe(200)
      const result = await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(body) })
      expect(result.ok).toBe(true)
      if (number === 1) {
        expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { partNumber: 1, checksum: md5(webm) })).json()).toEqual({ error: 'PART_CHECKSUM_CONFLICT' })
        expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})).statusCode).toBe(409)
      }
      expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/parts/${number}`, { etag: result.headers.get('etag') })).statusCode).toBe(200)
    }
    expect((await request(owner, 'GET', `/api/v1/media/uploads/${upload.id}`)).json().parts).toHaveLength(upload.partCount)
    expect((await finish(upload)).checksum).toBe(md5(bytes))
  })
  it('recovers provider completion after database rollback and aborts multipart without leaking reservations', async () => {
    const limits = getMediaLimits(), bytes = Buffer.alloc(limits.multipartThreshold); webm.copy(bytes)
    const upload = await init(bytes)
    await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/multipart`, {})
    for (let number = 1; number <= upload.partCount; number++) {
      const part = bytes.subarray((number - 1) * upload.partSize, Math.min(number * upload.partSize, bytes.length))
      const signed = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { partNumber: number, checksum: md5(part) })
      expect((await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(part) })).ok).toBe(true)
    }
    const [session] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, upload.id))
    // Complete externally, reproducing provider success with database state still uploading.
    const parts = await provider.listParts({ key: session.stagingKey, uploadId: session.providerUploadId! })
    await provider.completeMultipart({ key: session.stagingKey, uploadId: session.providerUploadId!, parts })
    expect((await finish(upload)).uploadStatus).toBe('complete')
    const aborted = await init(bytes)
    await request(owner, 'POST', `/api/v1/media/uploads/${aborted.id}/multipart`, {})
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${aborted.id}/abort`, {})).json()).toMatchObject({ status: 'aborted' })
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: bytes.length, reservedBytes: 0, activeUploads: 0 })
  })
  it('protects saved sources and revisions, shares duplicate links, and guards project lifecycle playback', async () => {
    const upload = await init(); await put(upload, webm); const asset = await finish(upload)
    let detail = (await request(owner, 'GET', `/api/v1/projects/${projectId}`)).json()
    detail.state.wizard.sourceAssetId = asset.id; detail.state.wizard.sourceState = 'uploaded'
    const saved = await request(owner, 'PUT', `/api/v1/projects/${projectId}/draft`, { expectedRevision: detail.project.revision, title: detail.project.title, description: detail.project.description, status: detail.project.status, settings: detail.settings, state: detail.state })
    expect(saved.statusCode).toBe(200); detail = saved.json()
    expect((await request(owner, 'DELETE', `/api/v1/projects/${projectId}/media/${asset.id}`, {})).json()).toEqual({ error: 'MEDIA_REFERENCED' })
    const duplicate = await request(owner, 'POST', `/api/v1/projects/${projectId}/duplicate`, { expectedRevision: detail.project.revision })
    expect(duplicate.statusCode).toBe(201)
    const copy = duplicate.json()
    expect((await request(owner, 'GET', `/api/v1/projects/${copy.project.id}/media`)).json().assets[0].id).toBe(asset.id)
    expect((await request(owner, 'POST', `/api/v1/projects/${projectId}/archive`, { expectedRevision: detail.project.revision })).statusCode).toBe(200)
    expect((await request(owner, 'GET', `/api/v1/projects/${copy.project.id}/media`)).json().uploads).toEqual([])
    expect((await request(owner, 'POST', `/api/v1/media/${asset.id}/url`, { disposition: 'inline' })).statusCode).toBe(200)
    expect((await request(owner, 'POST', `/api/v1/projects/${copy.project.id}/archive`, { expectedRevision: copy.project.revision })).statusCode).toBe(200)
    expect((await request(owner, 'POST', `/api/v1/media/${asset.id}/url`, { disposition: 'inline' })).json()).toEqual({ error: 'MEDIA_NO_ACTIVE_PROJECT' })
    expect((await request(owner, 'DELETE', `/api/v1/media/${asset.id}`, {})).json()).toEqual({ error: 'MEDIA_REFERENCED' })
    expect((await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'x.webm', mimeType: 'video/webm', size: webm.length, checksum: md5(webm) })).json()).toEqual({ error: 'PROJECT_ARCHIVED' })
  })
  it('rejects foreign and unlinked source IDs and keeps tombstone bytes charged', async () => {
    const upload = await init(); await put(upload, webm); const asset = await finish(upload)
    const foreignProject = await request(stranger, 'POST', '/api/v1/projects', { title: 'Other owner', type: 'movie_recap' })
    const foreign = foreignProject.json(); foreign.state.wizard.sourceAssetId = asset.id; foreign.state.wizard.sourceState = 'uploaded'
    const foreignSave = await request(stranger, 'PUT', `/api/v1/projects/${foreign.project.id}/draft`, { expectedRevision: foreign.project.revision, title: foreign.project.title, description: foreign.project.description, status: foreign.project.status, settings: foreign.settings, state: foreign.state })
    expect(foreignSave.statusCode).toBe(409); expect(foreignSave.json()).toEqual({ error: 'MEDIA_NOT_READY' })
    expect((await request(owner, 'DELETE', `/api/v1/projects/${projectId}/media/${asset.id}`, {})).statusCode).toBe(200)
    const detail = (await request(owner, 'GET', `/api/v1/projects/${projectId}`)).json()
    detail.state.wizard.sourceAssetId = asset.id; detail.state.wizard.sourceState = 'uploaded'
    expect((await request(owner, 'PUT', `/api/v1/projects/${projectId}/draft`, { expectedRevision: detail.project.revision, title: detail.project.title, description: detail.project.description, status: detail.project.status, settings: detail.settings, state: detail.state })).json()).toEqual({ error: 'MEDIA_NOT_READY' })
    expect((await request(owner, 'DELETE', `/api/v1/media/${asset.id}`, {})).json().asset.deletedAt).toBeTruthy()
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json().usedBytes).toBe(webm.length)
    const [row] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, asset.id))
    expect(await provider.head(row.finalKey)).not.toBeNull()
  })
  it('paginates every asset and releases only never-issued reservations', async () => {
    for (let number = 0; number < 3; number++) {
      const upload = await init(webm, { fileName: `page-${number}.webm` })
      expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/abort`, {})).json().status).toBe('aborted')
    }
    const first = (await request(owner, 'GET', `/api/v1/projects/${projectId}/media?page=1&pageSize=2`)).json()
    const second = (await request(owner, 'GET', `/api/v1/projects/${projectId}/media?page=2&pageSize=2`)).json()
    expect(first).toMatchObject({ total: 3, page: 1, pageSize: 2, hasMore: true })
    expect(second).toMatchObject({ total: 3, hasMore: false })
    expect(new Set([...first.assets, ...second.assets].map((asset: { id: string }) => asset.id)).size).toBe(3)
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: 0, reservedBytes: 0, activeUploads: 0 })
  })
  it('rejects a multipart full-file checksum mismatch even when every signed part is valid', async () => {
    const limits = getMediaLimits(), bytes = Buffer.alloc(limits.multipartThreshold); webm.copy(bytes)
    const upload = await init(bytes, { checksum: md5(webm) })
    await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/multipart`, {})
    for (let number = 1; number <= upload.partCount; number++) {
      const part = bytes.subarray((number - 1) * upload.partSize, Math.min(number * upload.partSize, bytes.length))
      const signed = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { partNumber: number, checksum: md5(part) })
      expect((await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(part) })).ok).toBe(true)
    }
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})).json()).toEqual({ error: 'UPLOAD_INTEGRITY_FAILED' })
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: bytes.length, reservedBytes: 0, activeUploads: 0 })
  })
  it('recovers an immutable final after database rollback and serializes simultaneous completes', async () => {
    const upload = await init(); await put(upload, webm)
    const [session] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, upload.id))
    const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, upload.assetId))
    const staged = await provider.head(session.stagingKey)
    await provider.promote({ stagingKey: session.stagingKey, finalKey: asset.finalKey, etag: staged!.etag, size: asset.size, mimeType: 'video/webm', metadata: { 'upload-id': session.id, checksum: asset.checksum } })
    // Expiry cannot destroy recovery of server-validated immutable promotion.
    await db.update(mediaUploads).set({ createdAt: new Date(Date.now() - 3600000), expiresAt: new Date(Date.now() - 1000) }).where(eq(mediaUploads.id, upload.id))
    const results = await Promise.all([request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {}), request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/complete`, {})])
    expect(results.map((response) => response.statusCode)).toEqual([200, 200])
    expect(results[0].json().asset.id).toBe(results[1].json().asset.id)
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: webm.length, reservedBytes: 0, activeUploads: 0 })
  })
  it('recovers an uncommitted provider multipart ID before aborting and releasing reservation', async () => {
    const bytes = Buffer.alloc(getMediaLimits().multipartThreshold); webm.copy(bytes)
    const upload = await init(bytes)
    const [session] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, upload.id))
    const remote = await provider.createMultipart({ key: session.stagingKey })
    expect(await provider.findMultipart({ key: session.stagingKey })).toBe(remote)
    const result = await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/abort`, {})
    expect(result.json().status).toBe('aborted')
    expect(await provider.findMultipart({ key: session.stagingKey })).toBeNull()
    await expect(provider.listParts({ key: session.stagingKey, uploadId: remote })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' })
    expect((await request(owner, 'GET', '/api/v1/media/usage')).json()).toMatchObject({ usedBytes: 0, reservedBytes: 0, activeUploads: 0 })
  })
  it('guards deleted project capabilities while preserving metadata and explicit abort', async () => {
    const upload = await init()
    const renamed = await request(owner, 'PATCH', `/api/v1/media/${upload.assetId}`, { displayName: 'Cafe\u0301/clip\\name.webm' })
    expect(renamed.json().asset.displayName).toBe('Café_clip_name.webm')
    const detail = (await request(owner, 'GET', `/api/v1/projects/${projectId}`)).json()
    expect((await request(owner, 'DELETE', `/api/v1/projects/${projectId}`, { expectedRevision: detail.project.revision })).statusCode).toBe(200)
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/url`, { checksum: md5(webm) })).json()).toEqual({ error: 'PROJECT_DELETED' })
    expect((await request(owner, 'GET', `/api/v1/media/${upload.assetId}`)).statusCode).toBe(200)
    expect((await request(owner, 'POST', `/api/v1/media/uploads/${upload.id}/abort`, {})).json().status).toBe('aborted')
  })
  it('protects uppercase historical source UUID references in drafts and revisions', async () => {
    const upload = await init(); await put(upload, webm); const asset = await finish(upload)
    const detail = (await request(owner, 'GET', `/api/v1/projects/${projectId}`)).json()
    const state = structuredClone(detail.state)
    state.wizard.sourceAssetId = asset.id.toUpperCase(); state.wizard.sourceState = 'uploaded'
    await db.update(projectDrafts).set({ state }).where(eq(projectDrafts.projectId, projectId))
    expect((await request(owner, 'DELETE', `/api/v1/projects/${projectId}/media/${asset.id}`, {})).json()).toEqual({ error: 'MEDIA_REFERENCED' })
    await db.update(projectDrafts).set({ state: detail.state }).where(eq(projectDrafts.projectId, projectId))
    await db.update(projectRevisions).set({ snapshot: sql`jsonb_set(${projectRevisions.snapshot}, '{state,wizard,sourceAssetId}', to_jsonb(${asset.id.toUpperCase()}::text))` }).where(eq(projectRevisions.projectId, projectId))
    expect((await request(owner, 'DELETE', `/api/v1/projects/${projectId}/media/${asset.id}`, {})).json()).toEqual({ error: 'MEDIA_REFERENCED' })
    await db.delete(projectMedia).where(eq(projectMedia.assetId, asset.id))
    expect((await request(owner, 'DELETE', `/api/v1/media/${asset.id}`, {})).json()).toEqual({ error: 'MEDIA_REFERENCED' })
  })
  it('bounds contended media requests and leaves unrelated requests responsive', async () => {
    const upload = await init(), blocker = await pool.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select id from projects where id = $1 for update', [projectId])
      const blocked = await request(owner, 'GET', `/api/v1/media/uploads/${upload.id}`)
      expect(blocked.statusCode).toBe(503)
      expect(blocked.json()).toEqual({ error: 'MEDIA_BUSY' })
      expect(blocked.headers['retry-after']).toBe('1')
      expect((await request(stranger, 'GET', '/api/v1/media/usage')).statusCode).toBe(200)
    } finally { await blocker.query('rollback'); blocker.release() }
  })
  it('bounds ordinary project mutations while completion holds the project lock', async () => {
    const upload = await init()
    const project = (await request(owner, 'GET', `/api/v1/projects/${projectId}`)).json()
    const blocker = await pool.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select id from projects where id = $1 for update', [projectId])
      const start = Date.now()
      const response = await request(owner, 'PATCH', `/api/v1/projects/${projectId}`, { expectedRevision: project.project.revision, title: 'Contended metadata' })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual({ error: 'MEDIA_BUSY' })
      expect(response.headers['retry-after']).toBe('1')
      expect(Date.now() - start).toBeLessThan(2000)
      expect((await request(owner, 'GET', `/api/v1/media/uploads/${upload.id}`)).statusCode).toBe(503)
      expect((await request(stranger, 'GET', '/api/v1/media/usage')).statusCode).toBe(200)
    } finally { await blocker.query('rollback'); blocker.release() }
  })
  it('accepts original signed audio and image fixtures without inventing probe metadata', async () => {
    const fixtures = [
      { bytes: await readFile('var/phase2d-fixtures/tone.wav'), fileName: 'tone.wav', mimeType: 'audio/wav', type: 'audio' },
      { bytes: await readFile('var/phase2d-fixtures/design.png'), fileName: 'design.png', mimeType: 'image/png', type: 'image' },
    ]
    for (const fixture of fixtures) {
      const upload = await init(fixture.bytes, { fileName: fixture.fileName, mimeType: fixture.mimeType })
      expect(upload.asset.mediaType).toBe(fixture.type)
      await put(upload, fixture.bytes)
      const asset = await finish(upload)
      expect(asset).toMatchObject({ uploadStatus: 'complete', validationStatus: 'pending_validation', mediaType: fixture.type, width: null, height: null, duration: null, codecMetadata: null })
      const url = await request(owner, 'POST', `/api/v1/media/${asset.id}/url`, { disposition: 'inline' })
      expect(url.statusCode).toBe(200)
      const bytes = await fetch(url.json().url)
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(fixture.bytes)
    }
  })
})
