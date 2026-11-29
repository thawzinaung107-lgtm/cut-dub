import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { db, pool } from '../../db/client.js'
import { auditEvents, emailVerificationTokens, passwordResetTokens, roles, sessions, userPreferences, userProfiles, userRoles, users } from '../../db/schema.js'
import { buildServer } from '../../server/app.js'
import type { FastifyInstance } from 'fastify'
import type { AuthUser } from '../../server/auth/service.js'

if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw new Error('Authentication tests require an isolated _test database')

const basePassword = 'CorrectHorseBatteryStaple-Phase2A'

async function register(email: string, password = basePassword) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email, password, displayName: 'Phase Two Tester' } })
}

async function mailToken(email: string, kind: 'verify-email' | 'reset-password'): Promise<string> {
  const directory = join(process.cwd(), 'var', 'test-mail')
  const files = await readdir(directory)
  for (const file of files.reverse()) {
    const message = JSON.parse(await readFile(join(directory, file), 'utf8')) as { to: string; text: string }
    if (message.to !== email || !message.text.includes(kind)) continue
    const url = new URL(message.text.split(': ').at(-1) ?? '')
    const token = url.searchParams.get('token')
    if (token) return token
  }
  throw new Error(`No ${kind} message was captured`)
}

async function verifyAccount(email: string) {
  const token = await mailToken(email, 'verify-email')
  const response = await app.inject({ method: 'GET', url: `/api/v1/auth/verify-email?token=${encodeURIComponent(token)}` })
  expect(response.statusCode).toBe(200)
}

let app: FastifyInstance

beforeAll(async () => { app = await buildServer() })
afterAll(async () => { await app.close(); await pool.end(); await rm(join(process.cwd(), 'var', 'test-mail'), { recursive: true, force: true }) })
beforeEach(async () => {
  await app.close()
  app = await buildServer()
  await rm(join(process.cwd(), 'var', 'test-mail'), { recursive: true, force: true })
  await db.delete(auditEvents)
  await db.delete(emailVerificationTokens)
  await db.delete(passwordResetTokens)
  await db.delete(sessions)
  await db.delete(userRoles)
  await db.delete(userPreferences)
  await db.delete(userProfiles)
  await db.delete(users)
})

describe('authentication API', () => {
  it('registers, rejects duplicate normalized email, verifies email, logs in, persists session, and logs out', async () => {
    const email = 'phase2a-register@example.test'
    const created = await register(email)
    expect(created.statusCode).toBe(201)
    expect((await register(email.toUpperCase())).statusCode).toBe(409)
    const rolesAvailable = await db.select().from(roles)
    expect(rolesAvailable.map((role) => role.name)).toEqual(expect.arrayContaining(['user', 'admin', 'super_admin']))
    await verifyAccount(email)

    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: basePassword } })
    expect(login.statusCode).toBe(200)
    const cookies = login.cookies
    const sessionCookie = cookies.find((cookie) => cookie.name === 'capdub_session')
    const csrfCookie = cookies.find((cookie) => cookie.name === 'capdub_csrf')
    expect(sessionCookie?.httpOnly).toBe(true)
    expect(sessionCookie?.value).toBeTruthy()
    expect(csrfCookie?.value).toBeTruthy()

    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { capdub_session: sessionCookie!.value } })
    expect(me.statusCode).toBe(200)
    const meBody = me.json() as { user: AuthUser }
    expect(meBody.user.email).toBe(email)
    expect(meBody.user.roles).toContain('user')

    const blocked = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', cookies: { capdub_session: sessionCookie!.value, capdub_csrf: csrfCookie!.value } })
    expect(blocked.statusCode).toBe(403)
    const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', cookies: { capdub_session: sessionCookie!.value, capdub_csrf: csrfCookie!.value }, headers: { 'x-csrf-token': csrfCookie!.value } })
    expect(logout.statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { capdub_session: sessionCookie!.value } })).statusCode).toBe(401)
  })

  it('rejects invalid credentials with generic errors and requires verification before login', async () => {
    const email = 'phase2a-invalid@example.test'
    await register(email)
    const unverified = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: basePassword } })
    const unknown = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'absent@example.test', password: basePassword } })
    const wrongPassword = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: `${basePassword}-wrong` } })
    expect(unverified.statusCode).toBe(401)
    expect(unverified.json()).toEqual({ error: 'INVALID_CREDENTIALS' })
    expect(unknown.json()).toEqual(unverified.json())
    expect(wrongPassword.json()).toEqual(unverified.json())
  })

  it('resets password and revokes existing sessions', async () => {
    const email = 'phase2a-reset@example.test'
    await register(email)
    await verifyAccount(email)
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: basePassword } })
    const sessionCookie = login.cookies.find((cookie) => cookie.name === 'capdub_session')!
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/forgot-password', payload: { email } })).json()).toEqual({ status: 'reset_requested' })
    const token = await mailToken(email, 'reset-password')
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/reset-password', payload: { token, password: 'NewCorrectHorseBatteryStaple-Phase2A' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'NewCorrectHorseBatteryStaple-Phase2A' } })).statusCode).toBe(200)
  })

  it('rejects unauthenticated profile access and applies registration rate limits', async () => {
    expect((await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', payload: { displayName: 'Nope', locale: 'en' } })).statusCode).toBe(401)
    const responses = await Promise.all(Array.from({ length: 7 }, (_, index) => register(`phase2a-rate-${index}@example.test`)))
    expect(responses.some((response) => response.statusCode === 429)).toBe(true)
  })

  it('rejects expired sessions and enforces role boundaries', async () => {
    const email = 'phase2a-role@example.test'
    await register(email)
    await verifyAccount(email)
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: basePassword } })
    const sessionCookie = login.cookies.find((cookie) => cookie.name === 'capdub_session')!
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/access', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/v1/super-admin/access', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(403)
    const user = (await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1))[0]!
    const adminRole = (await db.select({ id: roles.id }).from(roles).where(eq(roles.name, 'admin')).limit(1))[0]!
    const superAdminRole = (await db.select({ id: roles.id }).from(roles).where(eq(roles.name, 'super_admin')).limit(1))[0]!
    await db.insert(userRoles).values({ userId: user.id, roleId: adminRole.id })
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/access', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/v1/super-admin/access', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(403)
    await db.insert(userRoles).values({ userId: user.id, roleId: superAdminRole.id })
    expect((await app.inject({ method: 'GET', url: '/api/v1/super-admin/access', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(200)
    const [session] = await db.select().from(sessions).where(eq(sessions.userId, (await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1))[0]!.id))
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.id, session!.id))
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { capdub_session: sessionCookie.value } })).statusCode).toBe(401)
  })
 })
