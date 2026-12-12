import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import { sql } from 'drizzle-orm'
import { db, pool } from '../db/client.js'
import { config } from './config.js'
import { registerAuthRoutes } from './auth/routes.js'
import { registerProjectRoutes } from './projects/routes.js'
import { registerPreferenceRoutes } from './preferences/routes.js'
import { registerMediaRoutes } from './media/routes.js'
import { registerProcessingRoutes } from './processing/routes.js'
import { registerPipelineRoutes } from './pipeline/routes.js'
import { registerAiRoutes } from './ai/routes.js'
import { registerTranscriptionRoutes } from './transcription/routes.js'
import { registerTranslationRoutes } from './translation/routes.js'
import { registerRecapRoutes } from './recap/routes.js'
import { registerVoiceRoutes } from './voice/routes.js'
import { registerRenderRoutes } from './render/routes.js'
import { registerFrontend } from './frontend.js'
export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: config.NODE_ENV !== 'test', trustProxy: config.TRUST_PROXY, bodyLimit: 64 * 1024 })
  await app.register(helmet, { contentSecurityPolicy: false })
  await app.register(cors, { origin: config.FRONTEND_ORIGIN, credentials: true })
  await app.register(cookie)
  await app.register(rateLimit, {
    global: true, max: 120, timeWindow: '1 minute',
    allowList: (request) => !/^\/(api|health)(\/|$)/.test(request.url.split('?')[0]),
  })

  app.get('/health/live', async () => ({ status: 'ok' }))
  app.get('/health/ready', async (_request, reply) => {
    try {
      await db.execute(sql`select 1`)
      return { status: 'ready' }
    } catch {
      return reply.code(503).send({ status: 'unavailable' })
    }
  })
  app.get('/api/v1/meta/roles', async () => ({ roles: ['user', 'admin', 'super_admin'] }))
  await registerAuthRoutes(app)
  await app.register(registerProjectRoutes)
  await app.register(registerPreferenceRoutes)
  await app.register(registerMediaRoutes)
  await app.register(registerProcessingRoutes)
  await app.register(registerPipelineRoutes)
  await app.register(registerAiRoutes)
  await app.register(registerTranscriptionRoutes)
  await app.register(registerTranslationRoutes)
  await app.register(registerRecapRoutes)
  await app.register(registerVoiceRoutes)
  await app.register(registerRenderRoutes)
  if (config.SERVE_FRONTEND) await registerFrontend(app, config.FRONTEND_DIST_DIR)
  return app
}

export async function closeServer(app: FastifyInstance): Promise<void> {
  await app.close()
  await pool.end()
}
