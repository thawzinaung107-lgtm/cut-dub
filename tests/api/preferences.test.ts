import { randomUUID } from 'node:crypto'
import argon2 from 'argon2'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { db, pool } from '../../db/client.js'
import { auditEvents, roles, userPreferences, userProfiles, userRoles, users } from '../../db/schema.js'
import { buildServer } from '../../server/app.js'
import { config } from '../../server/config.js'

const databaseName = decodeURIComponent(new URL(config.DATABASE_URL).pathname).split('/').pop() ?? ''
if (config.NODE_ENV !== 'test' || !databaseName.endsWith('_test')) {
  throw new Error('Preferences integration tests require NODE_ENV=test and a database name ending in _test')
}

const base = '/api/v1/preferences'
const password = 'Preferences-Integration-Password-42'
type Actor = { id: string; cookie: string; csrf: string; address: string }
let app: FastifyInstance
let passwordHash: string
let owner: Actor
let stranger: Actor
const fixtureIds: string[] = []

function request(actor: Actor | null, method: 'GET' | 'PATCH', payload?: unknown, csrf = true, url = base) {
  return app.inject({
    method, url, payload: payload as Record<string, unknown> | undefined,
    remoteAddress: actor?.address ?? '127.0.0.81',
    headers: {
      ...(actor ? { cookie: actor.cookie } : {}),
      ...(actor && csrf ? { 'x-csrf-token': actor.csrf } : {}),
    },
  })
}

async function fixture(role: 'user' | 'admin' | 'super_admin', address: string): Promise<Actor> {
  const id = randomUUID()
  fixtureIds.push(id)
  const email = `preferences-${id}@example.test`
  await db.insert(users).values({ id, email, passwordHash, emailVerifiedAt: new Date() })
  await db.insert(userProfiles).values({ userId: id, displayName: 'Unchanged profile' })
  const [assignedRole] = await db.insert(roles).values({ name: role }).onConflictDoUpdate({ target: roles.name, set: { name: role } }).returning()
  await db.insert(userRoles).values({ userId: id, roleId: assignedRole.id })
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: address, payload: { email, password } })
  expect(response.statusCode).toBe(200)
  const csrf = response.cookies.find((cookie) => cookie.name === 'capdub_csrf')?.value
  expect(csrf).toBeTruthy()
  return { id, address, csrf: csrf!, cookie: response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') }
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: './migrations' })
  passwordHash = await argon2.hash(password, { type: argon2.argon2id })
})
beforeEach(async () => {
  app = await buildServer()
  owner = await fixture('user', '127.0.0.71')
  stranger = await fixture('user', '127.0.0.72')
})
afterEach(async () => {
  await app?.close()
  if (fixtureIds.length) {
    await db.delete(auditEvents).where(inArray(auditEvents.userId, fixtureIds))
    await db.delete(users).where(inArray(users.id, fixtureIds))
    fixtureIds.length = 0
  }
})
afterAll(async () => { await pool.end() })

describe('authenticated user preferences', () => {
  it('requires a session for reads and writes and CSRF for writes', async () => {
    expect((await request(null, 'GET')).statusCode).toBe(401)
    expect((await request(null, 'PATCH', { locale: 'en' })).statusCode).toBe(401)
    expect((await request(owner, 'PATCH', { locale: 'en' }, false)).statusCode).toBe(403)
    const mismatched = await app.inject({ method: 'PATCH', url: base, payload: { locale: 'en' }, headers: { cookie: owner.cookie, 'x-csrf-token': 'wrong-token' }, remoteAddress: owner.address })
    expect(mismatched.statusCode).toBe(403)
    expect((await request(owner, 'GET')).json()).toEqual({ locale: 'my', tourVersion: 0, tourCompletedAt: null })
  })

  it('defaults missing rows to Myanmar, preserves explicit English and stores completion across server restarts', async () => {
    expect((await request(owner, 'GET')).json()).toEqual({ locale: 'my', tourVersion: 0, tourCompletedAt: null })
    await db.insert(userPreferences).values({ userId: owner.id, locale: 'en' })
    expect((await request(owner, 'GET')).json()).toEqual({ locale: 'en', tourVersion: 0, tourCompletedAt: null })
    const completed = await request(owner, 'PATCH', { tour: { version: 1, completed: true } })
    expect(completed.statusCode).toBe(200)
    expect(completed.json()).toEqual({ locale: 'en', tourVersion: 1, tourCompletedAt: expect.stringMatching(/Z$/) })
    const saved = completed.json()
    await app.close()
    app = await buildServer()
    expect((await request(owner, 'GET')).json()).toEqual(saved)
    const profileUpdate = await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', remoteAddress: owner.address, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf }, payload: { displayName: 'Updated profile', locale: 'en' } })
    expect(profileUpdate.statusCode).toBe(200)
    expect((await request(owner, 'GET')).json()).toEqual(saved)
    expect((await request(stranger, 'GET')).json()).toEqual({ locale: 'my', tourVersion: 0, tourCompletedAt: null })
    expect((await request(owner, 'PATCH', { locale: 'my' })).json()).toEqual({ ...saved, locale: 'my' })
    expect((await request(owner, 'PATCH', { tour: { version: 1, completed: false } })).json()).toEqual({ locale: 'my', tourVersion: 1, tourCompletedAt: null })
  })

  it('rejects empty, unknown, invalid and cross-account properties without changing preferences', async () => {
    const initial = (await request(owner, 'GET')).json()
    for (const payload of [
      {}, null, [], { locale: 'fr' }, { locale: null }, { locale: 'en', extra: true },
      { tour: {} }, { tour: { version: 2, completed: true } }, { tour: { version: 1, completed: 'yes' } },
      { tour: { version: 1, completed: true, extra: true } },
      { userId: stranger.id, locale: 'en' }, { displayName: 'Overwrite' },
      { tourVersion: 1, tourCompletedAt: new Date().toISOString() }, { project: { title: 'Overwrite' } },
    ]) {
      const response = await request(owner, 'PATCH', payload)
      expect(response.statusCode).toBe(400)
    }
    expect((await request(owner, 'GET')).json()).toEqual(initial)
    expect((await request(stranger, 'GET')).json()).toEqual(initial)
  })

  it('atomically upserts disjoint concurrent edits without losing locale or tour completion', async () => {
    const responses = await Promise.all([
      request(owner, 'PATCH', { locale: 'en' }),
      request(owner, 'PATCH', { tour: { version: 1, completed: true } }),
    ])
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200])
    const saved = (await request(owner, 'GET')).json()
    expect(saved).toEqual({ locale: 'en', tourVersion: 1, tourCompletedAt: expect.stringMatching(/Z$/) })
    const repeated = await Promise.all([
      request(owner, 'PATCH', { locale: 'my' }),
      request(owner, 'PATCH', { tour: { version: 1, completed: false } }),
    ])
    expect(repeated.map((response) => response.statusCode)).toEqual([200, 200])
    expect((await request(owner, 'GET')).json()).toEqual({ locale: 'my', tourVersion: 1, tourCompletedAt: null })
    const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, owner.id))
    expect(profile.displayName).toBe('Unchanged profile')
  })

  it('keeps project drafts and profile fields untouched and rejects attempts to write them', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/v1/projects', remoteAddress: owner.address, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'idempotency-key': randomUUID() }, payload: { title: 'Preference-safe draft', type: 'video_editor' } })
    expect(created.statusCode).toBe(201)
    const project = created.json()
    const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, owner.id))
    expect((await request(owner, 'PATCH', { locale: 'en', tour: { version: 1, completed: true } })).statusCode).toBe(200)
    const loaded = await app.inject({ method: 'GET', url: `/api/v1/projects/${project.project.id}`, headers: { cookie: owner.cookie }, remoteAddress: owner.address })
    expect(loaded.json()).toEqual(project)
    expect(await db.select().from(userProfiles).where(eq(userProfiles.userId, owner.id))).toEqual([profile])
    expect((await request(owner, 'PATCH', { locale: 'my', projectId: project.project.id, title: 'Changed' })).statusCode).toBe(400)
  })

  it('does not let admin or super_admin roles address another user’s preferences', async () => {
    const completed = (await request(owner, 'PATCH', { locale: 'en', tour: { version: 1, completed: true } })).json()
    for (const [role, address] of [['admin', '127.0.0.73'], ['super_admin', '127.0.0.74']] as const) {
      const actor = await fixture(role, address)
      expect((await request(actor, 'GET', undefined, true, `${base}?userId=${owner.id}`)).json()).toEqual({ locale: 'my', tourVersion: 0, tourCompletedAt: null })
      expect((await request(actor, 'PATCH', { userId: owner.id, locale: 'my' })).statusCode).toBe(400)
      expect((await request(actor, 'PATCH', { locale: 'en' })).statusCode).toBe(200)
      expect((await request(owner, 'GET')).json()).toEqual(completed)
    }
  })
})
