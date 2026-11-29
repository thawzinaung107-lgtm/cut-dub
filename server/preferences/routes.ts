import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { getPreferences, patchPreferences } from './service.js'

const preferencePatch = z.object({
  locale: z.enum(['en', 'my']).optional(),
  tour: z.object({ version: z.literal(1), completed: z.boolean() }).strict().optional(),
}).strict().refine((value) => value.locale !== undefined || value.tour !== undefined)

export async function registerPreferenceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/preferences', { preHandler: [requireAuth] }, async (request) => getPreferences(request.user!.id))
  app.patch('/api/v1/preferences', { preHandler: [requireAuth, requireCsrf], bodyLimit: 1024 }, async (request, reply) => {
    const parsed = preferencePatch.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_PREFERENCES' })
    return patchPreferences(request.user!.id, parsed.data)
  })
}
