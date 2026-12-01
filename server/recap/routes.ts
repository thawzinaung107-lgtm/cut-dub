import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { AiGatewayError } from '../ai/gateway.js'
import { RecapAdapterError } from '../ai/recap-adapters.js'
import { createRecap, getRecap, getRecapProgress, listRecaps, recapProviderPreview, cancelRecap, retryRecap, listRecapVersions, listRecapLines, editRecapLines, exportRecap } from './service.js'
import { RecapError, uuid, parseRecap as parse, recapCreateSchema, recapEditSchema, recapListQuerySchema, recapLineQuerySchema, recapExportQuerySchema } from './schema.js'
const projectParams = z.object({ projectId: uuid }).strict(), runParams = z.object({ id: uuid }).strict(), empty = z.object({}).strict()
export async function registerRecapRoutes(app: FastifyInstance): Promise<void> {
 app.setErrorHandler<FastifyError>((error, request, reply) => {
  if (error instanceof RecapError || error instanceof AiGatewayError || error instanceof RecapAdapterError) {
   const status = error instanceof RecapAdapterError ? error.status === 429 ? 429 : 503 : error.status
   if (status === 503) reply.header('retry-after', '2')
   return reply.code(status).send({ error: error.code })
  }
  if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
  if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_RECAP_REQUEST' })
  request.log.error({ code: 'RECAP_INTERNAL_ERROR' }, 'Recap request failed')
  return reply.code(500).send({ error: 'RECAP_INTERNAL_ERROR' })
 })
 const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `recap:${request.ip}` } }
 const read = { bodyLimit: 16384, preHandler: [requireAuth], config }, write = { bodyLimit: 262144, preHandler: [requireAuth, requireCsrf], config }
 const projectPath = '/api/v1/projects/:projectId/recaps', runPath = '/api/v1/recaps/:id'
 app.get(`${projectPath}/provider-preview`, read, async (r) => ({ provider: await recapProviderPreview(r.user!.id, parse(projectParams, r.params).projectId) }))
 app.post(projectPath, write, async (r, reply) => { const run = await createRecap(r.user!.id, parse(projectParams, r.params).projectId, parse(uuid, r.headers['idempotency-key']), parse(recapCreateSchema, r.body)); return reply.code(201).send({ run }) })
 app.get(projectPath, read, async (r) => { const q = parse(recapListQuerySchema, r.query); return listRecaps(r.user!.id, parse(projectParams, r.params).projectId, q.page, q.pageSize, q.state, q.sourceKind, q.sourceRunId) })
 app.get(runPath, read, async (r) => ({ run: await getRecap(r.user!.id, parse(runParams, r.params).id) }))
 app.get(`${runPath}/progress`, read, async (r) => ({ run: await getRecapProgress(r.user!.id, parse(runParams, r.params).id) }))
 app.post(`${runPath}/cancel`, write, async (r) => { parse(empty, r.body ?? {}); return { run: await cancelRecap(r.user!.id, parse(runParams, r.params).id) } })
 app.post(`${runPath}/retry`, write, async (r) => { parse(empty, r.body ?? {}); return { run: await retryRecap(r.user!.id, parse(runParams, r.params).id) } })
 app.get(`${runPath}/versions`, read, async (r) => listRecapVersions(r.user!.id, parse(runParams, r.params).id))
 app.get(`${runPath}/lines`, read, async (r) => { const q = parse(recapLineQuerySchema, r.query); return listRecapLines(r.user!.id, parse(runParams, r.params).id, q.page, q.pageSize, q.version) })
 app.patch(`${runPath}/lines`, write, async (r) => editRecapLines(r.user!.id, parse(runParams, r.params).id, parse(recapEditSchema, r.body)))
 app.get(`${runPath}/export`, read, async (r, reply) => { const q = parse(recapExportQuerySchema, r.query), result = await exportRecap(r.user!.id, parse(runParams, r.params).id, q.version); return reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="recap-${result.version}.txt"`).send(result.body) })
}
