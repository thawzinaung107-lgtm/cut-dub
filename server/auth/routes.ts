import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { config } from '../config.js'
import { AUTH_COOKIE, CSRF_COOKIE, authenticate, createAudit, getUserBySession, registerUser, requestPasswordReset, resetPassword, revokeSession, updateProfile, verifyEmail, type AuthUser } from './service.js'

const credentialsSchema = z.object({ email: z.string().email().max(320), password: z.string().min(12).max(128) })
const registrationSchema = credentialsSchema.extend({ displayName: z.string().trim().min(1).max(80) })
const resetSchema = z.object({ token: z.string().min(40).max(100), password: z.string().min(12).max(128) })
const profileSchema = z.object({ displayName: z.string().trim().min(1).max(80), locale: z.enum(['en', 'my']) })

function requestMeta(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers['user-agent'] }
}

function setSessionCookies(reply: FastifyReply, token: string, csrfToken: string, expiresAt: Date): void {
  const secure = config.COOKIE_SECURE
  reply.setCookie(AUTH_COOKIE, token, { httpOnly: true, secure, sameSite: 'lax', path: '/', expires: expiresAt })
  reply.setCookie(CSRF_COOKIE, csrfToken, { httpOnly: false, secure, sameSite: 'lax', path: '/', expires: expiresAt })
}

function clearSessionCookies(reply: FastifyReply): void {
  reply.clearCookie(AUTH_COOKIE, { path: '/' })
  reply.clearCookie(CSRF_COOKIE, { path: '/' })
}

function parseBody<T>(schema: z.ZodType<T>, request: FastifyRequest): T | null {
  const parsed = schema.safeParse(request.body)
  return parsed.success ? parsed.data : null
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = request.cookies[AUTH_COOKIE]
  const user = token ? await getUserBySession(token) : null
  if (!user) {
    reply.code(401).send({ error: 'UNAUTHORIZED' })
    return
  }
  request.user = user
}

export async function requireCsrf(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const csrfCookie = request.cookies[CSRF_COOKIE]
  const csrfHeader = request.headers['x-csrf-token']
  if (!csrfCookie || typeof csrfHeader !== 'string' || csrfCookie !== csrfHeader) {
    reply.code(403).send({ error: 'CSRF_FAILED' })
  }
}

export function requireRole(...allowedRoles: AuthUser['roles']): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    if (!request.user || !request.user.roles.some((role) => allowedRoles.includes(role))) reply.code(403).send({ error: 'FORBIDDEN' })
  }
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/auth/register', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = parseBody(registrationSchema, request)
    if (!body) return reply.code(400).send({ error: 'INVALID_INPUT' })
    try {
      await registerUser(body.email, body.password, body.displayName, requestMeta(request))
      return reply.code(201).send({ status: 'verification_required' })
    } catch (error) {
      if (error instanceof Error && error.message === 'EMAIL_ALREADY_REGISTERED') return reply.code(409).send({ error: 'EMAIL_ALREADY_REGISTERED' })
      throw error
    }
  })

  app.get('/api/v1/auth/verify-email', async (request, reply) => {
    const query = z.object({ token: z.string().min(40).max(100) }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'INVALID_INPUT' })
    try {
      await verifyEmail(query.data.token)
      return reply.send({ status: 'verified' })
    } catch {
      return reply.code(400).send({ error: 'INVALID_VERIFICATION_TOKEN' })
    }
  })

  app.post('/api/v1/auth/login', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = parseBody(credentialsSchema, request)
    if (!body) return reply.code(400).send({ error: 'INVALID_INPUT' })
    try {
      const result = await authenticate(body.email, body.password, requestMeta(request))
      setSessionCookies(reply, result.token, result.csrfToken, result.expiresAt)
      return reply.send({ user: result.user })
    } catch {
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' })
    }
  })

  app.post('/api/v1/auth/logout', { preHandler: [requireAuth, requireCsrf] }, async (request, reply) => {
    const token = request.cookies[AUTH_COOKIE]
    if (token) await revokeSession(token)
    clearSessionCookies(reply)
    await createAudit('auth.logout', request.user?.id ?? null, request.ip, request.headers['user-agent'])
    return reply.code(204).send()
  })

  app.get('/api/v1/auth/me', { preHandler: requireAuth }, async (request) => ({ user: request.user }))

  app.post('/api/v1/auth/forgot-password', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = z.object({ email: z.string().email().max(320) }).safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'INVALID_INPUT' })
    await requestPasswordReset(body.data.email, requestMeta(request))
    return reply.send({ status: 'reset_requested' })
  })

  app.post('/api/v1/auth/reset-password', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = parseBody(resetSchema, request)
    if (!body) return reply.code(400).send({ error: 'INVALID_INPUT' })
    try {
      await resetPassword(body.token, body.password)
      return reply.send({ status: 'password_reset' })
    } catch {
      return reply.code(400).send({ error: 'INVALID_RESET_TOKEN' })
    }
  })

  app.patch('/api/v1/auth/profile', { preHandler: [requireAuth, requireCsrf] }, async (request, reply) => {
    const body = parseBody(profileSchema, request)
    if (!body || !request.user) return reply.code(400).send({ error: 'INVALID_INPUT' })
    const user = await updateProfile(request.user.id, body.displayName, body.locale)
    return reply.send({ user })
  })
  app.get('/api/v1/admin/access', { preHandler: [requireAuth, requireRole('admin', 'super_admin')] }, async () => ({ status: 'allowed' }))
  app.get('/api/v1/super-admin/access', { preHandler: [requireAuth, requireRole('super_admin')] }, async () => ({ status: 'allowed' }))

}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser
  }
}
