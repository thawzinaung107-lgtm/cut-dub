import 'dotenv/config'
import { z } from 'zod'

const booleanFromEnv = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true')

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(32),
  FRONTEND_ORIGIN: z.string().url().default('http://localhost:5173'),
  PUBLIC_APP_URL: z.string().url().default('http://localhost:5173'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  VERIFY_TOKEN_TTL_HOURS: z.coerce.number().int().min(1).max(72).default(24),
  RESET_TOKEN_TTL_MINUTES: z.coerce.number().int().min(1).max(120).default(30),
  COOKIE_SECURE: booleanFromEnv,
  MAIL_TRANSPORT: z.enum(['file', 'smtp']).default('file'),
  MAIL_FROM: z.string().email().default('no-reply@capdub.local'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_DIR: z.string().default('var/mail'),
  // Number of proxy hops in front of the API; enables X-Forwarded-For parsing so rate limits
  // key on real client IPs instead of the proxy's address (which would throttle everyone together).
  TRUST_PROXY: booleanFromEnv,
})

const parsed = configSchema.safeParse(process.env)
if (!parsed.success) {
  throw new Error(`Invalid backend configuration: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`)
}

export const config = parsed.data

if (config.NODE_ENV === 'production') {
  if (!config.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in production')
  if (config.MAIL_TRANSPORT !== 'smtp' || !config.SMTP_HOST || !config.SMTP_PORT) {
    throw new Error('Production requires a configured SMTP transport')
  }
}
