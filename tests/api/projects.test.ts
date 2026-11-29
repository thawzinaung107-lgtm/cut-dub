import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import argon2 from 'argon2'
import { inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { db, pool } from '../../db/client.js'
import { auditEvents, roles, userRoles, users } from '../../db/schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'
import { defaultProjectState, defaultSettings, projectDetailSchema, projectListSchema, revisionListSchema, type ProjectDetail, type SaveDraft } from '../../shared/projects.js'

const databaseName = decodeURIComponent(new URL(config.DATABASE_URL).pathname).split('/').pop() ?? ''
if (config.NODE_ENV !== 'test' || !databaseName.endsWith('_test')) {
  throw new Error('Project integration tests require NODE_ENV=test and a database name ending in _test')
}

const base = '/api/v1/projects'
const password = 'Project-Persistence-Integration-Password-42'
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type Actor = { id: string; cookie: string; csrf: string; address: string }
let app: FastifyInstance
let owner: Actor
let stranger: Actor
let admin: Actor
let superAdmin: Actor
let passwordHash: string
const fixtureIds: string[] = []

function request(actor: Actor | null, method: Method, url: string, payload?: unknown, key: string = randomUUID(), csrf = true) {
  return app.inject({
    method, url, payload: payload as Record<string, unknown> | undefined,
    remoteAddress: actor?.address ?? '127.0.0.90',
    headers: {
      ...(actor ? { cookie: actor.cookie } : {}),
      ...(actor && csrf ? { 'x-csrf-token': actor.csrf } : {}),
      ...(method === 'GET' ? {} : { 'idempotency-key': key }),
    },
  })
}

async function fixture(role: 'user' | 'admin' | 'super_admin', address: string): Promise<Actor> {
  const id = randomUUID()
  fixtureIds.push(id)
  const email = `projects-${id}@example.test`
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  const [assignedRole] = await db.insert(roles).values({ name: role }).onConflictDoUpdate({ target: roles.name, set: { name: role } }).returning()
  await db.insert(userRoles).values({ userId: id, roleId: assignedRole.id })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  expect(response.json().user.roles).toContain(role)
  const cookies = response.cookies
  const csrf = cookies.find((cookie) => cookie.name === 'capdub_csrf')?.value
  expect(csrf).toBeTruthy()
  return { id, address, csrf: csrf!, cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') }
}

async function create(title = 'Persistence project', type: ProjectDetail['project']['type'] = 'movie_recap') {
  const response = await request(owner, 'POST', base, { title, type })
  expect(response.statusCode).toBe(201)
  return projectDetailSchema.parse(response.json())
}

function draft(value: ProjectDetail, overrides: Partial<SaveDraft> = {}): SaveDraft {
  return { expectedRevision: value.project.revision, title: value.project.title, description: value.project.description, status: value.project.status, settings: structuredClone(value.settings), state: structuredClone(value.state), ...overrides }
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  passwordHash = await argon2.hash(password, { type: argon2.argon2id })
})
beforeEach(async () => {
  app = await buildServer()
  owner = await fixture('user', '127.0.0.11')
  stranger = await fixture('user', '127.0.0.12')
  admin = await fixture('admin', '127.0.0.13')
  superAdmin = await fixture('super_admin', '127.0.0.14')
})
afterEach(async () => {
  await app?.close()
  if (fixtureIds.length) {
    // Only remove this suite's fixtures; foreign keys cascade their project data.
    await db.delete(auditEvents).where(inArray(auditEvents.userId, fixtureIds))
    await db.delete(users).where(inArray(users.id, fixtureIds))
    fixtureIds.length = 0
  }
})
afterAll(async () => { await pool.end() })

describe('project persistence API', () => {
  it('persists wizard/editor state and settings, duplicates independently, and restores complete revision snapshots', async () => {
    const editorProject = await create('Editor starting point', 'video_editor')
    expect(editorProject.state.screen).toBe('editor')
    let value = await create('  Burmese film  ')
    expect(value.project).toMatchObject({ ownerId: owner.id, title: 'Burmese film', revision: 1, status: 'draft', archivedAt: null, deletedAt: null, lastOpenedAt: null })
    expect(value.settings).toEqual(defaultSettings)
    expect(value.state).toEqual(defaultProjectState)
    expect(value.project.createdAt).toMatch(/Z$/)
    const id = value.project.id
    const state = structuredClone(defaultProjectState)
    state.screen = 'editor'
    state.wizard = { currentStep: 5, fileName: 'မြန်မာ-film.mp4', fileSize: '240 MB', sourceState: 'local_pending_upload', script: 'မြန်မာ စာသား', voice: 'Bella', style: 'Cinematic' }
    state.editor.timeline = { fps: 60, durationFrames: 9000, zoom: 150 }
    state.editor.tracks = [{ id: randomUUID(), kind: 'video', name: 'Primary footage', clips: [{ id: randomUUID(), assetId: randomUUID(), startFrame: 30, durationFrames: 600 }] }]
    state.editor.captions = { enabled: true, style: 'Bold', cues: [{ id: randomUUID(), text: 'မြန်မာ subtitles', startFrame: 30, endFrame: 90 }] }
    state.editor.audio = { muted: true, volume: 0.3, voiceTrackIds: [randomUUID()] }
    state.editor.preview = { frame: 120, speed: '1.5' }
    state.editor.canvas = { width: 1920, height: 1080 }
    state.editor.preferences = { snap: false, showSafeArea: true }
    const settings = { sourceLanguage: 'en', targetLanguage: 'my', aspectRatio: '16:9', resolution: '2160p' } as const
    const saved = await request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { title: 'Saved title', description: 'Complete saved description', status: 'in_progress', settings, state }))
    expect(saved.statusCode).toBe(200)
    value = projectDetailSchema.parse(saved.json())
    expect(value.project.revision).toBe(2)
    expect(value.settings).toEqual(settings)
    expect(value.state).toEqual(state)
    await app.close()
    app = await buildServer()
    for (const path of [`${base}/${id}`, `${base}/${id}/draft`]) {
      const loaded = await request(owner, 'GET', path)
      expect(loaded.statusCode).toBe(200)
      expect(projectDetailSchema.parse(loaded.json())).toEqual(value)
    }
    const opened = await request(owner, 'POST', `${base}/${id}/opened`, {})
    expect(opened.statusCode).toBe(200)
    expect(opened.json().project.revision).toBe(2)
    expect(opened.json().project.updatedAt).toBe(value.project.updatedAt)
    expect(opened.json().project.lastOpenedAt).toMatch(/Z$/)
    const copied = await request(owner, 'POST', `${base}/${id}/duplicate`, { expectedRevision: 2 })
    expect(copied.statusCode).toBe(201)
    const copy = projectDetailSchema.parse(copied.json())
    expect(copy.project).toMatchObject({ title: 'Saved title (copy)', revision: 1, ownerId: owner.id, archivedAt: null, deletedAt: null })
    expect(copy.project.id).not.toBe(id)
    expect(copy.settings).toEqual(settings)
    expect(copy.state).toEqual(state)
    const metadata = await request(owner, 'PATCH', `${base}/${id}`, { expectedRevision: 2, title: 'Changed later', description: null, status: 'ready' })
    expect(metadata.statusCode).toBe(200)
    const changed = projectDetailSchema.parse(metadata.json())
    expect(changed.project.revision).toBe(3)
    const resetState = structuredClone(defaultProjectState)
    const reset = await request(owner, 'PUT', `${base}/${id}/draft`, draft(changed, { state: resetState, settings: defaultSettings }))
    expect(reset.statusCode).toBe(200)
    const restored = await request(owner, 'POST', `${base}/${id}/revisions/2/restore`, { expectedRevision: 4 })
    expect(restored.statusCode).toBe(200)
    const restoredDetail = projectDetailSchema.parse(restored.json())
    expect(restoredDetail.project).toMatchObject({ title: 'Saved title', description: 'Complete saved description', status: 'in_progress', type: 'movie_recap', revision: 5 })
    expect(restoredDetail.settings).toEqual(settings)
    expect(restoredDetail.state).toEqual(state)
    expect((await request(owner, 'GET', `${base}/${copy.project.id}`)).json()).toEqual(copy)
    const revisions = await request(owner, 'GET', `${base}/${id}/revisions`)
    expect(revisionListSchema.parse(revisions.json()).revisions.map((row) => row.revision)).toEqual([5, 4, 3, 2, 1])
    const events = await pool.query('select event_type from project_activity where project_id = $1 order by created_at, id', [id])
    expect(events.rows.map((row) => row.event_type)).toEqual(expect.arrayContaining(['created', 'draft_saved', 'opened', 'updated', 'revision_restored']))
  })

  it('enforces archive and trash lifecycle restrictions while keeping owner reads available', async () => {
    let value = await create()
    const id = value.project.id
    const archived = await request(owner, 'POST', `${base}/${id}/archive`, { expectedRevision: 1 })
    expect(archived.statusCode).toBe(200)
    value = projectDetailSchema.parse(archived.json())
    expect(value.project.archivedAt).toMatch(/Z$/)
    expect((await request(owner, 'GET', `${base}?view=archived`)).json().projects.map((row: { id: string }) => row.id)).toContain(id)
    expect((await request(owner, 'GET', `${base}?view=all`)).json().projects).toHaveLength(0)
    for (const [method, suffix, body] of [
      ['PATCH', '', { expectedRevision: 2, title: 'Forbidden' }],
      ['PUT', '/draft', draft(value)],
      ['POST', '/duplicate', { expectedRevision: 2 }],
      ['POST', '/archive', { expectedRevision: 2 }],
      ['POST', '/opened', {}],
      ['POST', '/revisions/1/restore', { expectedRevision: 2 }],
    ] as const) {
      const response = await request(owner, method, `${base}/${id}${suffix}`, body)
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ error: 'PROJECT_ARCHIVED' })
    }
    const unarchived = await request(owner, 'POST', `${base}/${id}/unarchive`, { expectedRevision: 2 })
    expect(unarchived.statusCode).toBe(200)
    expect(unarchived.json().project.archivedAt).toBeNull()
    expect((await request(owner, 'POST', `${base}/${id}/archive`, { expectedRevision: 3 })).statusCode).toBe(200)
    const deleted = await request(owner, 'DELETE', `${base}/${id}`, { expectedRevision: 4 })
    expect(deleted.statusCode).toBe(200)
    value = projectDetailSchema.parse(deleted.json())
    expect(value.project.deletedAt).toMatch(/Z$/)
    expect(value.project.archivedAt).not.toBeNull()
    for (const suffix of ['', '/draft', '/revisions']) expect((await request(owner, 'GET', `${base}/${id}${suffix}`)).statusCode).toBe(200)
    expect((await request(owner, 'GET', `${base}?view=trash`)).json().projects.map((row: { id: string }) => row.id)).toEqual([id])
    expect((await request(owner, 'GET', `${base}?view=archived`)).json().projects).toEqual([])
    for (const [method, suffix, body] of [
      ['PATCH', '', { expectedRevision: 5, title: 'Forbidden' }],
      ['PUT', '/draft', draft(value)],
      ['POST', '/duplicate', { expectedRevision: 5 }],
      ['POST', '/archive', { expectedRevision: 5 }],
      ['POST', '/unarchive', { expectedRevision: 5 }],
      ['DELETE', '', { expectedRevision: 5 }],
      ['POST', '/opened', {}],
      ['POST', '/revisions/1/restore', { expectedRevision: 5 }],
    ] as const) {
      const response = await request(owner, method, `${base}/${id}${suffix}`, body)
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ error: 'PROJECT_DELETED' })
    }
    const restored = await request(owner, 'POST', `${base}/${id}/restore`, { expectedRevision: 5 })
    expect(restored.statusCode).toBe(200)
    expect(restored.json().project).toMatchObject({ revision: 6, deletedAt: null, archivedAt: value.project.archivedAt })
    expect((await request(owner, 'POST', `${base}/${id}/unarchive`, { expectedRevision: 6 })).statusCode).toBe(200)
    expect((await request(owner, 'POST', `${base}/${id}/restore`, { expectedRevision: 7 })).json()).toEqual({ error: 'PROJECT_NOT_DELETED' })
    expect((await request(owner, 'POST', `${base}/${id}/unarchive`, { expectedRevision: 7 })).json()).toEqual({ error: 'PROJECT_NOT_ARCHIVED' })
  })

  it('supports isolated lists with literal search, type/status filters, pagination and deterministic sort directions', async () => {
    const alpha = await create('Alpha 100%_literal', 'subtitles')
    const beta = await create('Beta 100%_literal', 'thumbnail')
    const gamma = await create('Gamma other', 'subtitles')
    expect((await request(owner, 'PATCH', `${base}/${beta.project.id}`, { expectedRevision: 1, status: 'ready' })).statusCode).toBe(200)
    // Distinct timestamps avoid timing-dependent sort assertions.
    for (const [index, value] of [alpha, beta, gamma].entries()) {
      await pool.query('update projects set created_at = $2, updated_at = $3, last_opened_at = $4 where id = $1', [value.project.id, new Date(Date.UTC(2025, 0, index + 1)), new Date(Date.UTC(2025, 1, 3 - index)), index === 1 ? null : new Date(Date.UTC(2025, 2, index + 1))])
    }
    const expected = { title: [alpha.project.id, beta.project.id, gamma.project.id], created: [alpha.project.id, beta.project.id, gamma.project.id], updated: [gamma.project.id, beta.project.id, alpha.project.id], opened: [alpha.project.id, gamma.project.id, beta.project.id] }
    for (const sort of ['title', 'created', 'updated', 'opened'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        const response = await request(owner, 'GET', `${base}?view=all&sort=${sort}&direction=${direction}`)
        expect(response.statusCode).toBe(200)
        const list = projectListSchema.parse(response.json())
        const ids = direction === 'asc' ? expected[sort] : sort === 'opened' ? [gamma.project.id, alpha.project.id, beta.project.id] : [...expected[sort]].reverse()
        expect(list.projects.map((project) => project.id)).toEqual(ids)
        expect(list).toMatchObject({ total: 3, page: 1, pageSize: 20 })
      }
    }
    const page = projectListSchema.parse((await request(owner, 'GET', `${base}?sort=title&direction=asc&page=2&pageSize=1`)).json())
    expect(page.projects.map((project) => project.id)).toEqual([beta.project.id])
    expect(page).toMatchObject({ total: 3, page: 2, pageSize: 1 })
    expect((await request(owner, 'GET', `${base}?page=99&pageSize=1`)).json()).toMatchObject({ projects: [], total: 3 })
    const search = projectListSchema.parse((await request(owner, 'GET', `${base}?search=${encodeURIComponent('100%_LITERAL')}`)).json())
    expect(search.total).toBe(2)
    expect((await request(owner, 'GET', `${base}?type=subtitles&status=draft`)).json().total).toBe(2)
    expect((await request(owner, 'GET', `${base}?type=thumbnail&status=ready`)).json().projects.map((row: { id: string }) => row.id)).toEqual([beta.project.id])
    expect((await request(owner, 'GET', `${base}?search=no-match`)).json().total).toBe(0)
    expect((await request(stranger, 'GET', `${base}?view=all`)).json().total).toBe(0)
  })

  it('atomically deduplicates concurrent create and duplicate requests and persists exact replay across server restarts', async () => {
    const key = randomUUID()
    const body = { title: 'One concurrent project', type: 'video_editor' }
    const responses = await Promise.all(Array.from({ length: 8 }, () => request(owner, 'POST', base, body, key)))
    expect(responses.map((response) => response.statusCode)).toEqual(Array(8).fill(201))
    const original = projectDetailSchema.parse(responses[0].json())
    for (const response of responses) expect(response.json()).toEqual(original)
    expect((await request(owner, 'GET', base)).json().total).toBe(1)
    const conflict = await request(owner, 'POST', base, { ...body, title: 'Different intent' }, key)
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' })
    const duplicateKey = randomUUID()
    const duplicateBody = { expectedRevision: 1, title: 'Single copy' }
    const copies = await Promise.all(Array.from({ length: 8 }, () => request(owner, 'POST', `${base}/${original.project.id}/duplicate`, duplicateBody, duplicateKey)))
    expect(copies.map((response) => response.statusCode)).toEqual(Array(8).fill(201))
    for (const response of copies) expect(response.json()).toEqual(copies[0].json())
    expect((await request(owner, 'GET', base)).json().total).toBe(2)
    expect((await request(owner, 'PATCH', `${base}/${original.project.id}`, { expectedRevision: 1, title: 'Changed after creation' })).statusCode).toBe(200)
    await app.close()
    app = await buildServer()
    const replay = await request(owner, 'POST', base, { type: 'video_editor', title: body.title }, key)
    expect(replay.statusCode).toBe(201)
    expect(replay.json()).toEqual(original)
    expect((await request(owner, 'POST', `${base}/${original.project.id}/duplicate`, duplicateBody, duplicateKey)).json()).toEqual(copies[0].json())
    const stored = await pool.query('select count(*)::int as count from project_idempotency where owner_id = $1 and key = any($2::uuid[])', [owner.id, [key, duplicateKey]])
    expect(stored.rows[0].count).toBe(2)
  })

  it('replays every mutation without advancing revisions and rejects reuse for another operation or body', async () => {
    let value = await create()
    const id = value.project.id
    const operations: { method: Method; path: string; body: unknown; key: string; response: unknown; status: number }[] = []
    async function mutation(method: Method, suffix: string, body: unknown) {
      const key = randomUUID()
      const path = `${base}/${id}${suffix}`
      const response = await request(owner, method, path, body, key)
      expect(response.statusCode).toBe(200)
      operations.push({ method, path, body, key, response: response.json(), status: response.statusCode })
      if (suffix !== '/opened') value = projectDetailSchema.parse(response.json())
    }
    await mutation('PATCH', '', { expectedRevision: 1, title: 'Metadata' })
    await mutation('PUT', '/draft', draft(value, { description: 'Draft description' }))
    await mutation('POST', '/opened', {})
    await mutation('POST', '/revisions/1/restore', { expectedRevision: 3 })
    await mutation('POST', '/archive', { expectedRevision: 4 })
    await mutation('POST', '/unarchive', { expectedRevision: 5 })
    await mutation('DELETE', '', { expectedRevision: 6 })
    await mutation('POST', '/restore', { expectedRevision: 7 })
    for (const operation of operations) {
      const replay = await request(owner, operation.method, operation.path, operation.body, operation.key)
      expect(replay.statusCode).toBe(operation.status)
      expect(replay.json()).toEqual(operation.response)
      const conflict = await request(owner, 'POST', base, { title: 'Different operation', type: 'thumbnail' }, operation.key)
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' })
    }
    expect((await request(owner, 'GET', `${base}/${id}`)).json().project.revision).toBe(8)
    const conflictKey = randomUUID()
    const stale = await request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { expectedRevision: 1 }), conflictKey)
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({ error: 'REVISION_CONFLICT' })
    expect((await request(owner, 'PATCH', `${base}/${id}`, { expectedRevision: 8, title: 'Subsequent mutation' })).statusCode).toBe(200)
    expect((await request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { expectedRevision: 1 }), conflictKey)).json()).toEqual(stale.json())
    const retained = await pool.query('select revision from projects where id = $1', [id])
    expect(retained.rows[0].revision).toBe(9)
  })

  it('serializes competing drafts, rejects stale revisions and retains exactly the latest thirty snapshots', async () => {
    let value = await create()
    const id = value.project.id
    const attempts = await Promise.all([
      request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { title: 'Writer one' })),
      request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { title: 'Writer two' })),
    ])
    expect(attempts.map((response) => response.statusCode).sort()).toEqual([200, 409])
    expect(attempts.find((response) => response.statusCode === 409)!.json()).toEqual({ error: 'REVISION_CONFLICT' })
    value = projectDetailSchema.parse(attempts.find((response) => response.statusCode === 200)!.json())
    for (let index = 0; index < 33; index++) {
      const saved = await request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { title: `Revision ${value.project.revision + 1}` }))
      expect(saved.statusCode).toBe(200)
      value = projectDetailSchema.parse(saved.json())
    }
    const revisions = revisionListSchema.parse((await request(owner, 'GET', `${base}/${id}/revisions`)).json()).revisions
    expect(revisions.map((row) => row.revision)).toEqual(Array.from({ length: 30 }, (_, index) => 35 - index))
    const missing = await request(owner, 'POST', `${base}/${id}/revisions/1/restore`, { expectedRevision: 35 })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ error: 'REVISION_NOT_FOUND' })
    const stale = await request(owner, 'POST', `${base}/${id}/revisions/6/restore`, { expectedRevision: 34 })
    expect(stale.statusCode).toBe(409)
    const restore = await request(owner, 'POST', `${base}/${id}/revisions/6/restore`, { expectedRevision: 35 })
    expect(restore.statusCode).toBe(200)
    expect(restore.json().project).toMatchObject({ revision: 36, title: 'Revision 6' })
    const retained = revisionListSchema.parse((await request(owner, 'GET', `${base}/${id}/revisions`)).json()).revisions
    expect(retained.map((row) => row.revision)).toEqual(Array.from({ length: 30 }, (_, index) => 36 - index))
  })

  it('denies every owner-scoped read and mutation to other users, including admin and super_admin across lifecycle states', async () => {
    let value = await create()
    const id = value.project.id
    for (const state of ['active', 'archived', 'deleted'] as const) {
      if (state === 'archived') {
        const archived = await request(owner, 'POST', `${base}/${id}/archive`, { expectedRevision: value.project.revision })
        value = projectDetailSchema.parse(archived.json())
      }
      if (state === 'deleted') {
        const deleted = await request(owner, 'DELETE', `${base}/${id}`, { expectedRevision: value.project.revision })
        value = projectDetailSchema.parse(deleted.json())
      }
      for (const actor of [stranger, admin, superAdmin]) {
        for (const suffix of ['', '/draft', '/revisions']) {
          const response = await request(actor, 'GET', `${base}/${id}${suffix}`)
          expect(response.statusCode).toBe(404)
          expect(response.json()).toEqual({ error: 'PROJECT_NOT_FOUND' })
        }
        for (const view of ['recent', 'all', 'archived', 'trash']) {
          expect((await request(actor, 'GET', `${base}?view=${view}`)).json().projects).toEqual([])
        }
        for (const [method, suffix, body] of [
          ['PATCH', '', { expectedRevision: value.project.revision, title: 'Stolen' }],
          ['PUT', '/draft', draft(value)],
          ['POST', '/duplicate', { expectedRevision: value.project.revision }],
          ['POST', '/archive', { expectedRevision: value.project.revision }],
          ['POST', '/unarchive', { expectedRevision: value.project.revision }],
          ['DELETE', '', { expectedRevision: value.project.revision }],
          ['POST', '/restore', { expectedRevision: value.project.revision }],
          ['POST', '/opened', {}],
          ['POST', '/revisions/1/restore', { expectedRevision: value.project.revision }],
        ] as const) {
          const response = await request(actor, method, `${base}/${id}${suffix}`, body)
          expect(response.statusCode).toBe(404)
          expect(response.json()).toEqual({ error: 'PROJECT_NOT_FOUND' })
        }
      }
      expect((await request(owner, 'GET', `${base}/${id}`)).json()).toEqual(value)
    }
  })

  it('requires authenticated sessions and CSRF for all mutation routes', async () => {
    const value = await create()
    const id = value.project.id
    for (const path of [base, `${base}/${id}`, `${base}/${id}/draft`, `${base}/${id}/revisions`]) {
      expect((await request(null, 'GET', path)).statusCode).toBe(401)
    }
    for (const [method, path, body] of [
      ['POST', base, { title: 'No session', type: 'movie_recap' }],
      ['PATCH', `${base}/${id}`, { expectedRevision: 1, title: 'Forbidden' }],
      ['PUT', `${base}/${id}/draft`, draft(value)],
      ['POST', `${base}/${id}/duplicate`, { expectedRevision: 1 }],
      ['POST', `${base}/${id}/archive`, { expectedRevision: 1 }],
      ['POST', `${base}/${id}/unarchive`, { expectedRevision: 1 }],
      ['DELETE', `${base}/${id}`, { expectedRevision: 1 }],
      ['POST', `${base}/${id}/restore`, { expectedRevision: 1 }],
      ['POST', `${base}/${id}/opened`, {}],
      ['POST', `${base}/${id}/revisions/1/restore`, { expectedRevision: 1 }],
    ] as const) {
      expect((await request(null, method, path, body)).statusCode).toBe(401)
      const csrf = await request(owner, method, path, body, randomUUID(), false)
      expect(csrf.statusCode).toBe(403)
      expect(csrf.json()).toEqual({ error: 'CSRF_FAILED' })
    }
    const mismatched = await app.inject({ method: 'POST', url: `${base}/${id}/opened`, headers: { cookie: owner.cookie, 'x-csrf-token': 'wrong', 'idempotency-key': randomUUID() }, payload: {} })
    expect(mismatched.statusCode).toBe(403)
    expect((await request(owner, 'GET', `${base}/${id}`)).json()).toEqual(value)
  })

  it('rejects invalid identifiers, strict-schema violations, ownership mass assignment and oversized bodies without leaking SQL', async () => {
    const value = await create()
    const id = value.project.id
    for (const body of [
      { title: '', type: 'movie_recap' },
      { title: 'Wrong type', type: 'unknown' },
      { title: 'x'.repeat(161), type: 'movie_recap' },
      { title: 'Owned', type: 'movie_recap', ownerId: stranger.id },
      { title: 'Revision', type: 'movie_recap', revision: 100 },
      { title: 'Archived', type: 'movie_recap', archivedAt: new Date().toISOString() },
    ]) expect((await request(owner, 'POST', base, body)).statusCode).toBe(400)
    for (const body of [
      { expectedRevision: 1, ownerId: stranger.id },
      { expectedRevision: 1, type: 'thumbnail' },
      { expectedRevision: 1, revision: 100, title: 'Escalated' },
      { expectedRevision: 1, deletedAt: null },
      { expectedRevision: 0, title: 'Bad revision' },
      { expectedRevision: 1 },
    ]) expect((await request(owner, 'PATCH', `${base}/${id}`, body)).statusCode).toBe(400)
    const invalidState = draft(value)
    const bodyWithSecret = { ...invalidState, state: { ...invalidState.state, admin: true } }
    expect((await request(owner, 'PUT', `${base}/${id}/draft`, bodyWithSecret)).statusCode).toBe(400)
    expect((await request(owner, 'PUT', `${base}/${id}/draft`, { ...draft(value), settings: { ...defaultSettings, unknown: true } })).statusCode).toBe(400)
    expect((await request(owner, 'PUT', `${base}/${id}/draft`, { ...draft(value), state: { ...value.state, schemaVersion: 2 } })).statusCode).toBe(400)
    expect((await request(owner, 'POST', `${base}/${id}/duplicate`, { expectedRevision: 1, ownerId: stranger.id })).statusCode).toBe(400)
    for (const suffix of ['', '/draft', '/revisions']) {
      const response = await request(owner, 'GET', `${base}/not-a-uuid${suffix}`)
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ error: 'INVALID_PROJECT_ID' })
    }
    for (const revision of ['zero', '0', '-1', '2147483648']) expect((await request(owner, 'POST', `${base}/${id}/revisions/${revision}/restore`, { expectedRevision: 1 })).statusCode).toBe(400)
    for (const query of ['page=0', 'pageSize=101', 'sort=sql', 'direction=sideways', 'view=everyone', 'type=nope', 'status=deleted', 'ownerId=ignored', 'page=1&page=2']) {
      expect((await request(owner, 'GET', `${base}?${query}`)).statusCode).toBe(400)
    }
    const missingKey = await app.inject({ method: 'POST', url: `${base}/${id}/opened`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf }, payload: {} })
    expect(missingKey.statusCode).toBe(400)
    expect(missingKey.json()).toEqual({ error: 'INVALID_IDEMPOTENCY_KEY' })
    expect((await request(owner, 'POST', `${base}/${id}/opened`, {}, 'not-a-uuid')).statusCode).toBe(400)
    const missing = await request(owner, 'GET', `${base}/${randomUUID()}`)
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ error: 'PROJECT_NOT_FOUND' })
    const largeState = structuredClone(value.state)
    largeState.editor.captions.cues = Array.from({ length: 20 }, (_, index) => ({ id: randomUUID(), text: 'x'.repeat(5000), startFrame: index * 30, endFrame: index * 30 + 30 }))
    const supported = await request(owner, 'PUT', `${base}/${id}/draft`, draft(value, { state: largeState }))
    expect(supported.statusCode).toBe(200)
    const tooLarge = await request(owner, 'POST', base, { title: 'x'.repeat(1024 * 1024), type: 'movie_recap' })
    expect(tooLarge.statusCode).toBe(413)
    expect(tooLarge.json()).toEqual({ error: 'PROJECT_BODY_TOO_LARGE' })
    const malformed = await app.inject({ method: 'POST', url: base, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'idempotency-key': randomUUID(), 'content-type': 'application/json' }, payload: '{broken json' })
    expect(malformed.statusCode).toBe(400)
    expect(malformed.json()).toEqual({ error: 'INVALID_REQUEST' })
    const retained = await pool.query('select owner_id, revision from projects where id = $1', [id])
    expect(retained.rows[0]).toEqual({ owner_id: owner.id, revision: 2 })
  })

  it('has normalized UUID tables, UTC timestamps, enums, owner indexes and enforced checks with idempotent migrations', async () => {
    const expectedTables = ['projects', 'project_settings', 'project_drafts', 'project_revisions', 'project_activity', 'project_idempotency']
    const tables = await pool.query("select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1::text[])", [expectedTables])
    expect(tables.rows.map((row) => row.table_name).sort()).toEqual([...expectedTables].sort())
    const columns = await pool.query("select table_name, column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = any($1::text[])", [expectedTables])
    const timestamps = columns.rows.filter((row) => row.column_name.endsWith('_at'))
    expect(timestamps.length).toBeGreaterThanOrEqual(9)
    expect(timestamps.every((row) => row.data_type === 'timestamp with time zone')).toBe(true)
    for (const column of columns.rows.filter((row) => row.column_name === 'id' || row.column_name.endsWith('_id') || row.column_name === 'key')) expect(column.data_type).toBe('uuid')
    const enums = await pool.query("select typname, enumlabel from pg_type join pg_enum on pg_type.oid = pg_enum.enumtypid where typname in ('project_type', 'project_workflow_status', 'project_activity_type')")
    expect(enums.rows.filter((row) => row.typname === 'project_type').map((row) => row.enumlabel).sort()).toEqual(['movie_recap', 'subtitles', 'voice_dubbing', 'video_editor', 'thumbnail'].sort())
    expect(enums.rows.filter((row) => row.typname === 'project_workflow_status').map((row) => row.enumlabel).sort()).toEqual(['draft', 'in_progress', 'ready'].sort())
    const constraints = await pool.query("select conname from pg_constraint where contype = 'c' and conrelid in (select oid from pg_class where relname = any($1::text[]))", [expectedTables])
    expect(constraints.rows.map((row) => row.conname)).toEqual(expect.arrayContaining(['projects_title_length', 'projects_description_length', 'projects_positive_revision', 'project_settings_source_language', 'project_settings_target_language', 'project_settings_aspect_ratio', 'project_settings_resolution', 'project_drafts_schema_version', 'project_revisions_positive_revision', 'project_idempotency_fingerprint', 'project_idempotency_response_status']))
    const indexes = await pool.query("select indexname from pg_indexes where schemaname = 'public' and tablename = 'projects'")
    expect(indexes.rows.map((row) => row.indexname)).toEqual(expect.arrayContaining(['projects_owner_updated_idx', 'projects_owner_created_idx', 'projects_owner_title_idx', 'projects_owner_opened_idx', 'projects_owner_lifecycle_idx', 'projects_owner_type_status_idx']))
    const value = await create()
    for (const [statement, params] of [
      ['update projects set revision = 0 where id = $1', [value.project.id]],
      ["update projects set title = '' where id = $1", [value.project.id]],
      ["update project_settings set source_language = 'invalid' where project_id = $1", [value.project.id]],
      ["update project_drafts set state = '{\"schemaVersion\":2}'::jsonb where project_id = $1", [value.project.id]],
      ['update project_revisions set revision = 0 where project_id = $1', [value.project.id]],
      ["insert into project_idempotency (owner_id, key, fingerprint, response_status, response_body) values ($1, $2, 'bad', 200, '{}'::jsonb)", [owner.id, randomUUID()]],
    ] as const) {
      await expect(pool.query(statement, [...params])).rejects.toMatchObject({ code: '23514' })
    }
    const before = await pool.query('select id, hash, created_at from drizzle.__drizzle_migrations order by id')
    await migrate(db, { migrationsFolder: './migrations' })
    await migrate(db, { migrationsFolder: './migrations' })
    expect((await pool.query('select id, hash, created_at from drizzle.__drizzle_migrations order by id')).rows).toEqual(before.rows)
    expect((await request(owner, 'GET', `${base}/${value.project.id}`)).json()).toEqual(value)
  })
})
