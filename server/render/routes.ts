import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { RenderError, saveComposition, getComposition, previewComposition, createRender, listRenders, getRender, mutateRender, renderDownload } from './service.js'
const project = z.object({ projectId: z.string().uuid() }), job = z.object({ id: z.string().uuid() })
function parse<T>(schema: z.ZodType<T>, value: unknown): T { const p = schema.safeParse(value); if (!p.success) throw new RenderError(400, 'INVALID_RENDER_REQUEST'); return p.data }
async function authorize(req: FastifyRequest, reply: FastifyReply, write = false) { await requireAuth(req, reply); if (reply.sent) return null; if (write) await requireCsrf(req, reply); return reply.sent ? null : req.user! }
export async function registerRenderRoutes(app: FastifyInstance) {
  app.setErrorHandler((error, request, reply) => { if (error instanceof RenderError) return reply.code(error.status).send({ error: error.code }); request.log.error(error); return reply.code(500).send({ error: 'RENDER_INTERNAL_ERROR' }) })
  app.get('/api/v1/projects/:projectId/composition', async (req, reply) => { const u = await authorize(req, reply); if (!u) return; const p = parse(project, req.params), q = parse(z.object({ revision: z.coerce.number().int().positive().optional() }).strict(), req.query); return { composition: await getComposition(u.id, p.projectId, q.revision) } })
  app.put('/api/v1/projects/:projectId/composition', { bodyLimit: 512 * 1024 }, async (req, reply) => { const u = await authorize(req, reply, true); if (!u) return; const p = parse(project, req.params), b = parse(z.object({ expectedRevision: z.number().int().nonnegative(), document: z.unknown() }).strict(), req.body); return { composition: await saveComposition(u.id, p.projectId, b.expectedRevision, b.document) } })
  app.get('/api/v1/projects/:projectId/composition/preview', async (req, reply) => { const u = await authorize(req, reply); if (!u) return; const p = parse(project, req.params), q = parse(z.object({ revision: z.coerce.number().int().positive().optional() }).strict(), req.query); return previewComposition(u.id, p.projectId, q.revision) })
  app.get('/api/v1/projects/:projectId/renders', async (req, reply) => { const u = await authorize(req, reply); if (!u) return; return { renders: await listRenders(u.id, parse(project, req.params).projectId) } })
  app.post('/api/v1/projects/:projectId/renders', async (req, reply) => { const u = await authorize(req, reply, true); if (!u) return; const b = parse(z.object({ revision: z.number().int().positive() }).strict(), req.body); return reply.code(201).send({ render: await createRender(u.id, parse(project, req.params).projectId, b.revision) }) })
  app.get('/api/v1/renders/:id', async (req, reply) => { const u = await authorize(req, reply); if (!u) return; return { render: await getRender(u.id, parse(job, req.params).id) } })
  for (const action of ['cancel','retry'] as const) app.post(`/api/v1/renders/:id/${action}`, async (req, reply) => { const u = await authorize(req, reply, true); if (!u) return; parse(z.object({}).strict(), req.body); return { render: await mutateRender(u.id, parse(job, req.params).id, action) } })
  app.get('/api/v1/renders/:id/download', async (req, reply) => { const u = await authorize(req, reply); if (!u) return; return renderDownload(u.id, parse(job, req.params).id) })
}
