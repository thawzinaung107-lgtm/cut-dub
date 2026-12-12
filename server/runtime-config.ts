import { z } from 'zod'

const booleanFromEnv = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true')

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  SERVE_FRONTEND: booleanFromEnv,
  FRONTEND_DIST_DIR: z.string().min(1).default('dist'),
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
  // Trust only a local reverse proxy for the supplied production setup.
  TRUST_PROXY: z.enum(['true', 'false', 'loopback']).default('false')
    .transform((value) => value === 'true' ? true : value === 'false' ? false : value),
})

export function loadConfig(env: NodeJS.ProcessEnv) {
  const parsed = configSchema.safeParse({
    ...env,
    API_PORT: env.API_PORT ?? env.PORT,
    SERVE_FRONTEND: env.SERVE_FRONTEND ?? (env.NODE_ENV === 'production' ? 'true' : 'false'),
  })
  if (!parsed.success) {
    throw new Error(`Invalid backend configuration: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`)
  }
  const config = parsed.data
  if (config.NODE_ENV === 'production') {
    if (!config.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in production')
    if (config.MAIL_TRANSPORT !== 'smtp' || !config.SMTP_HOST || !config.SMTP_PORT) {
      throw new Error('Production requires a configured SMTP transport')
    }
    for (const name of ['FRONTEND_ORIGIN', 'PUBLIC_APP_URL'] as const) {
      const url = new URL(config[name])
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error(`${name} must be an HTTPS origin in production`)
      }
    }
    if (new URL(config.FRONTEND_ORIGIN).origin !== new URL(config.PUBLIC_APP_URL).origin) {
      throw new Error('FRONTEND_ORIGIN and PUBLIC_APP_URL must use the same origin in production')
    }
    if (config.SESSION_SECRET.startsWith('replace-with-')) throw new Error('Replace SESSION_SECRET before production startup')
  }
  return config
}
