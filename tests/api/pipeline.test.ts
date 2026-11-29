import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { users, auditEvents } from '../../db/schema.js'
import { mediaAssets, mediaUploads, projectMedia } from '../../db/media-schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'
import { assertLocalTestStorage, getStorageConfig } from '../../server/storage/config.js'
import { getObjectStorage } from '../../server/storage/index.js'

if (config.NODE_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_test')) throw new Error('Pipeline API tests require an isolated _test database')
const storageConfig = getStorageConfig()
if (!storageConfig) throw new Error('Pipeline API tests require isolated private storage')
assertLocalTestStorage(storageConfig)
const storage = getObjectStorage()!
const ids: string[] = [], keys = new Set<string>()
let app: FastifyInstance, passwordHash: string, bytes: Buffer, projectId: string, assetId: string
interface Actor { id: string; cookie: string; csrf: string; address: string }
let owner: Actor, stranger: Actor
const password = 'Pipeline-API-Fixture-Password-2026!'

async function actor(address: string): Promise<Actor> {
  const id = randomUUID(), email = `pipeline-${id}@example.test`
  ids.push(id)
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  return { id, address, cookie: response.cookies.map((item) => `${item.name}=${item.value}`).join('; '), csrf: response.cookies.find((item) => item.name === 'capdub_csrf')!.value }
}
function request(who: Actor | null, method: 'GET' | 'POST', url: string, payload?: unknown, key = randomUUID(), csrf = true) {
  return app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, remoteAddress: who?.address ?? '127.0.0.94', headers: { ...(who ? { cookie: who.cookie } : {}), ...(who && csrf ? { 'x-csrf-token': who.csrf } : {}), 'idempotency-key': key } })
}
const base = () => `/api/v1/projects/${projectId}/pipelines`

beforeAll(async () => { passwordHash = await argon2.hash(password); bytes = await readFile(new URL('../fixtures/playable.webm', import.meta.url)) })
beforeEach(async () => {
  app = await buildServer()
  owner = await actor('127.0.0.61'); stranger = await actor('127.0.0.62')
  const project = await request(owner, 'POST', '/api/v1/projects', { title: 'Pipeline fixture', type: 'movie_recap' })
  expect(project.statusCode).toBe(201); projectId = project.json().project.id
  const checksum = createHash('md5').update(bytes).digest('base64')
  const upload = await request(owner, 'POST', `/api/v1/projects/${projectId}/media/uploads`, { fileName: 'pipeline.webm', mimeType: 'video/webm', size: bytes.length, checksum })
  expect(upload.statusCode).toBe(201)
  const session = upload.json(); assetId = session.assetId
  const [row] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, session.id))
  const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, assetId))
  keys.add(row.stagingKey); keys.add(asset.finalKey)
  const signed = await request(owner, 'POST', `/api/v1/media/uploads/${session.id}/url`, { checksum })
  expect((await fetch(signed.json().url, { method: 'PUT', headers: signed.json().headers, body: new Uint8Array(bytes) })).ok).toBe(true)
  expect((await request(owner, 'POST', `/api/v1/media/uploads/${session.id}/complete`, {})).statusCode).toBe(200)
})
afterEach(async () => {
  for (const key of keys) await storage.delete(key)
  keys.clear()
  await app.close()
  // Fixture-only deletion in a guarded, isolated database; no customer records.
  for (const id of ids) await pool.query('delete from pipeline_runs where owner_id=$1', [id])
  const assets = await db.select({ id: mediaAssets.id }).from(mediaAssets).where(inArray(mediaAssets.ownerId, ids))
  if (assets.length) await db.delete(projectMedia).where(inArray(projectMedia.assetId, assets.map((asset) => asset.id)))
  await db.delete(mediaUploads).where(inArray(mediaUploads.ownerId, ids))
  await db.delete(mediaAssets).where(inArray(mediaAssets.ownerId, ids))
  await db.delete(auditEvents).where(inArray(auditEvents.userId, ids))
  await db.delete(users).where(inArray(users.id, ids)); ids.length = 0
})
afterAll(async () => { await pool.end() })

describe('pipeline HTTP boundary', () => {
  it('requires authentication and CSRF, and rejects unknown presets or unsupported overrides', async () => {
    expect((await request(null, 'POST', base(), { assetId, preset: 'quick_analysis' })).statusCode).toBe(401)
    expect((await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' }, randomUUID(), false)).statusCode).toBe(403)
    expect((await request(owner, 'POST', base(), { assetId, preset: 'nonexistent' })).statusCode).toBe(400)
    // timeUs is a thumbnail override no preset advertises, and audio preparation has no video stages.
    expect((await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis', config: { timeUs: 1000 } })).statusCode).toBe(400)
    expect((await request(owner, 'POST', base(), { assetId, preset: 'audio_preparation', config: { frameCount: 4 } })).statusCode).toBe(400)
    expect((await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis', config: { unknown: 1 } })).statusCode).toBe(400)
  })

  it('creates a durable run with explicit required and optional stages and stable dependency edges', async () => {
    const created = await request(owner, 'POST', base(), { assetId, preset: 'full_analysis' })
    expect(created.statusCode).toBe(201)
    const run = created.json().run
    expect(run).toMatchObject({ preset: 'full_analysis', state: 'queued', progress: 0, reusedFromRunId: null, projectId, assetId })
    expect(run.requiredStages).toContain('scene_detection')
    expect(run.optionalStages).toEqual(['scene_thumbnails'])
    const detail = await request(owner, 'GET', `/api/v1/pipelines/${run.id}`)
    expect(detail.statusCode).toBe(200)
    const stages = detail.json().stages as { key: string; dependsOn: string[]; state: string }[]
    expect(stages.find((stage) => stage.key === 'keyframe_extraction')?.dependsOn).toEqual(['scene_detection'])
    expect(stages.find((stage) => stage.key === 'waveform_generation')?.dependsOn).toEqual(['audio_extraction'])
    expect(stages.find((stage) => stage.key === 'source_validation')?.state).toBe('completed')
    const listed = await request(owner, 'GET', `${base()}?state=active`)
    expect(listed.json().runs.map((entry: { id: string }) => entry.id)).toEqual([run.id])
  })

  it('replays an identical idempotent request and rejects a key reused for a different preset', async () => {
    const key = randomUUID()
    const first = await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' }, key)
    const second = await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' }, key)
    expect(first.statusCode).toBe(201); expect(second.statusCode).toBe(201)
    expect(second.json().run.id).toBe(first.json().run.id)
    expect((await request(owner, 'POST', base(), { assetId, preset: 'full_analysis' }, key)).statusCode).toBe(409)
  })

  it('refuses a second active run for the same owner while keeping other accounts independent', async () => {
    expect((await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' })).statusCode).toBe(201)
    const competing = await request(owner, 'POST', base(), { assetId, preset: 'audio_preparation' })
    expect(competing.statusCode).toBe(409)
    expect(competing.json().error).toBe('PIPELINE_ACTIVE_LIMIT')
    // The stranger owns a different account and is not blocked by the owner's active run.
    const foreignProject = await request(stranger, 'POST', '/api/v1/projects', { title: 'Stranger fixture', type: 'movie_recap' })
    const strangerRun = await request(stranger, 'POST', `/api/v1/projects/${foreignProject.json().project.id}/pipelines`, { assetId, preset: 'quick_analysis' })
    expect(strangerRun.statusCode).toBe(404)
  })

  it('hides every run and mutation from another account, including cross-project reads', async () => {
    const run = (await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' })).json().run
    for (const [method, url] of [['GET', `/api/v1/pipelines/${run.id}`], ['GET', `/api/v1/pipelines/${run.id}/history`], ['GET', `/api/v1/pipelines/${run.id}/manifest`], ['POST', `/api/v1/pipelines/${run.id}/cancel`], ['POST', `/api/v1/pipelines/${run.id}/retry`], ['POST', `/api/v1/pipelines/${run.id}/resume`]] as const) {
      const response = await request(stranger, method, url, method === 'POST' ? {} : undefined)
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ error: 'PIPELINE_NOT_FOUND' })
    }
    expect((await request(stranger, 'GET', base())).statusCode).toBe(404)
    expect((await request(owner, 'GET', '/api/v1/pipelines')).statusCode).toBe(200)
  })

  it('cancels a queued run, prevents downstream stages and rejects a duplicate cancel', async () => {
    const run = (await request(owner, 'POST', base(), { assetId, preset: 'full_analysis' })).json().run
    const cancelled = await request(owner, 'POST', `/api/v1/pipelines/${run.id}/cancel`, {})
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().run.state).toBe('cancelled')
    expect(cancelled.json().run.stages.filter((stage: { state: string }) => stage.state === 'queued' || stage.state === 'ready')).toEqual([])
    const again = await request(owner, 'POST', `/api/v1/pipelines/${run.id}/cancel`, {})
    expect(again.statusCode).toBe(409)
    expect(again.json().error).toBe('PIPELINE_NOT_CANCELLABLE')
    const history = await request(owner, 'GET', `/api/v1/pipelines/${run.id}/history`)
    expect(history.json().events.map((event: { type: string }) => event.type)).toEqual(expect.arrayContaining(['created', 'cancelled']))
  })

  it('refuses retry and resume on a run that has not failed', async () => {
    const run = (await request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' })).json().run
    const retry = await request(owner, 'POST', `/api/v1/pipelines/${run.id}/retry`, {})
    expect(retry.statusCode).toBe(409)
    expect(retry.json().error).toBe('PIPELINE_NOT_RETRYABLE')
    const resume = await request(owner, 'POST', `/api/v1/pipelines/${run.id}/resume`, {})
    expect(resume.statusCode).toBe(409)
    expect(resume.json().error).toBe('PIPELINE_NOT_RETRYABLE')
    const manifest = await request(owner, 'GET', `/api/v1/pipelines/${run.id}/manifest`)
    expect(manifest.statusCode).toBe(200)
    expect(manifest.json()).toEqual({ run: expect.objectContaining({ id: run.id }), manifest: null })
  })

  it('serializes concurrent creates to one run and returns the same run for the same key', async () => {
    const key = randomUUID()
    const responses = await Promise.all([request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' }, key), request(owner, 'POST', base(), { assetId, preset: 'quick_analysis' }, key)])
    const statuses = responses.map((response) => response.statusCode)
    expect(statuses).toContain(201)
    const ids = new Set(responses.filter((response) => response.statusCode === 201).map((response) => response.json().run.id))
    expect(ids.size).toBe(1)
    const rows = await pool.query('SELECT count(*)::int AS count FROM pipeline_runs WHERE owner_id=$1', [owner.id])
    expect(rows.rows[0].count).toBe(1)
  })

  it('refuses an asset that is not linked to the requested project and an unauthenticated catalogue read', async () => {
    const other = await request(owner, 'POST', '/api/v1/projects', { title: 'Other project', type: 'movie_recap' })
    const otherId = other.json().project.id
    const crossProject = await request(owner, 'POST', `/api/v1/projects/${otherId}/pipelines`, { assetId, preset: 'quick_analysis' })
    expect(crossProject.statusCode).toBe(404)
    expect((await request(null, 'GET', '/api/v1/pipelines/catalogue')).statusCode).toBe(401)
    const catalogue = await request(owner, 'GET', '/api/v1/pipelines/catalogue')
    expect(catalogue.json().presets.map((preset: { preset: string }) => preset.preset)).toEqual(['quick_analysis', 'full_analysis', 'audio_preparation'])
  })
})
