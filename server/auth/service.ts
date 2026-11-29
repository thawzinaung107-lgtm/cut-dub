import { and, eq, gt, isNull, lte } from 'drizzle-orm'
import { db } from '../../db/client.js'
import { auditEvents, emailVerificationTokens, passwordResetTokens, roles, sessions, userPreferences, userProfiles, userRoles, users } from '../../db/schema.js'
import { config } from '../config.js'
import { passwordResetEmail, mailer, verificationEmail } from '../mail/index.js'
import { createToken, hashPassword, hashToken, verifyPassword } from './crypto.js'

export const AUTH_COOKIE = 'capdub_session'
export const CSRF_COOKIE = 'capdub_csrf'

export type AuthUser = {
  id: string
  email: string
  displayName: string
  emailVerified: boolean
  roles: string[]
  locale: string
}

const now = () => new Date()
const expiryFromHours = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000)
const expiryFromMinutes = (minutes: number) => new Date(Date.now() + minutes * 60 * 1000)

export async function createAudit(eventType: string, userId: string | null, ipAddress?: string, userAgent?: string, metadata?: Record<string, unknown>): Promise<void> {
  await db.insert(auditEvents).values({ eventType, userId, ipAddress, userAgent, metadata: metadata ? JSON.stringify(metadata) : null })
}

export async function registerUser(email: string, password: string, displayName: string, requestMeta: { ip?: string; userAgent?: string }): Promise<{ userId: string }> {
  const normalizedEmail = email.trim().toLowerCase()
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, normalizedEmail)).limit(1)
  if (existing.length) throw new Error('EMAIL_ALREADY_REGISTERED')

  const passwordHash = await hashPassword(password)
  const token = createToken()
  const result = await db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values({ email: normalizedEmail, passwordHash }).returning({ id: users.id })
    if (!user) throw new Error('REGISTRATION_FAILED')
    await tx.insert(userProfiles).values({ userId: user.id, displayName: displayName.trim() })
    await tx.insert(userPreferences).values({ userId: user.id, locale: 'my' })
    const [role] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'user')).limit(1)
    if (!role) throw new Error('ROLE_SEED_MISSING')
    await tx.insert(userRoles).values({ userId: user.id, roleId: role.id })
    await tx.insert(emailVerificationTokens).values({ userId: user.id, tokenHash: hashToken(token), expiresAt: expiryFromHours(config.VERIFY_TOKEN_TTL_HOURS) })
    return user
  })
  await mailer.send(verificationEmail(normalizedEmail, token))
  await createAudit('auth.registered', result.id, requestMeta.ip, requestMeta.userAgent)
  return { userId: result.id }
}

export async function verifyEmail(token: string): Promise<void> {
  const tokenHash = hashToken(token)
  const [record] = await db.select().from(emailVerificationTokens).where(and(eq(emailVerificationTokens.tokenHash, tokenHash), isNull(emailVerificationTokens.consumedAt), gt(emailVerificationTokens.expiresAt, now()))).limit(1)
  if (!record) throw new Error('INVALID_VERIFICATION_TOKEN')
  await db.transaction(async (tx) => {
    await tx.update(emailVerificationTokens).set({ consumedAt: now() }).where(eq(emailVerificationTokens.id, record.id))
    await tx.update(users).set({ emailVerifiedAt: now(), updatedAt: now() }).where(eq(users.id, record.userId))
  })
  await createAudit('auth.email_verified', record.userId)
}

export async function authenticate(email: string, password: string, requestMeta: { ip?: string; userAgent?: string }): Promise<{ user: AuthUser; token: string; csrfToken: string; expiresAt: Date }> {
  const normalizedEmail = email.trim().toLowerCase()
  const [record] = await db.select({ user: users, profile: userProfiles, preferences: userPreferences }).from(users).leftJoin(userProfiles, eq(userProfiles.userId, users.id)).leftJoin(userPreferences, eq(userPreferences.userId, users.id)).where(eq(users.email, normalizedEmail)).limit(1)
  const valid = record ? await verifyPassword(record.user.passwordHash, password) : false
  if (!record || !valid || record.user.disabledAt || !record.user.emailVerifiedAt) {
    await createAudit('auth.login_failed', record?.user.id ?? null, requestMeta.ip, requestMeta.userAgent)
    throw new Error('INVALID_CREDENTIALS')
  }
  const user = await getUserById(record.user.id)
  if (!user) throw new Error('INVALID_CREDENTIALS')
  const token = createToken()
  const csrfToken = createToken()
  const expiresAt = expiryFromHours(config.SESSION_TTL_HOURS)
  await db.insert(sessions).values({ userId: user.id, tokenHash: hashToken(token), expiresAt })
  await createAudit('auth.login_succeeded', user.id, requestMeta.ip, requestMeta.userAgent)
  return { user, token, csrfToken, expiresAt }
}

export async function getUserById(userId: string): Promise<AuthUser | null> {
  const [record] = await db.select({ user: users, profile: userProfiles, preferences: userPreferences }).from(users).leftJoin(userProfiles, eq(userProfiles.userId, users.id)).leftJoin(userPreferences, eq(userPreferences.userId, users.id)).where(eq(users.id, userId)).limit(1)
  if (!record || record.user.disabledAt) return null
  const roleRows = await db.select({ name: roles.name }).from(userRoles).innerJoin(roles, eq(roles.id, userRoles.roleId)).where(eq(userRoles.userId, userId))
  return { id: record.user.id, email: record.user.email, displayName: record.profile?.displayName ?? '', emailVerified: Boolean(record.user.emailVerifiedAt), roles: roleRows.map((row) => row.name), locale: record.preferences?.locale ?? 'en' }
}

export async function getUserBySession(token: string): Promise<AuthUser | null> {
  const [session] = await db.select().from(sessions).where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now()))).limit(1)
  if (!session) return null
  await db.update(sessions).set({ lastSeenAt: now() }).where(eq(sessions.id, session.id))
  return getUserById(session.userId)
}

export async function revokeSession(token: string): Promise<void> {
  await db.update(sessions).set({ revokedAt: now() }).where(eq(sessions.tokenHash, hashToken(token)))
}

export async function requestPasswordReset(email: string, requestMeta: { ip?: string; userAgent?: string }): Promise<void> {
  const normalizedEmail = email.trim().toLowerCase()
  const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, normalizedEmail)).limit(1)
  if (!user) return
  const token = createToken()
  await db.insert(passwordResetTokens).values({ userId: user.id, tokenHash: hashToken(token), expiresAt: expiryFromMinutes(config.RESET_TOKEN_TTL_MINUTES) })
  await mailer.send(passwordResetEmail(user.email, token))
  await createAudit('auth.password_reset_requested', user.id, requestMeta.ip, requestMeta.userAgent)
}

export async function resetPassword(token: string, password: string): Promise<void> {
  const [record] = await db.select().from(passwordResetTokens).where(and(eq(passwordResetTokens.tokenHash, hashToken(token)), isNull(passwordResetTokens.consumedAt), gt(passwordResetTokens.expiresAt, now()))).limit(1)
  if (!record) throw new Error('INVALID_RESET_TOKEN')
  const passwordHash = await hashPassword(password)
  await db.transaction(async (tx) => {
    await tx.update(passwordResetTokens).set({ consumedAt: now() }).where(eq(passwordResetTokens.id, record.id))
    await tx.update(users).set({ passwordHash, updatedAt: now() }).where(eq(users.id, record.userId))
    await tx.update(sessions).set({ revokedAt: now() }).where(and(eq(sessions.userId, record.userId), isNull(sessions.revokedAt)))
  })
  await createAudit('auth.password_reset_completed', record.userId)
}

export async function updateProfile(userId: string, displayName: string, locale: string): Promise<AuthUser | null> {
  await db.transaction(async (tx) => {
    await tx.update(userProfiles).set({ displayName: displayName.trim(), updatedAt: now() }).where(eq(userProfiles.userId, userId))
    await tx.update(userPreferences).set({ locale, updatedAt: now() }).where(eq(userPreferences.userId, userId))
  })
  return getUserById(userId)
}

export async function purgeExpiredTokens(): Promise<void> {
  await db.delete(emailVerificationTokens).where(lte(emailVerificationTokens.expiresAt, now()))
  await db.delete(passwordResetTokens).where(lte(passwordResetTokens.expiresAt, now()))
}
