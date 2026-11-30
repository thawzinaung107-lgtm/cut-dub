import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { AiGatewayError } from '../ai/gateway.js'
import { TranslationAdapterError } from '../ai/translation-adapters.js'
import { TRANSCRIPT_EXPORT_MIME_TYPES, TRANSCRIPT_EXPORT_EXTENSIONS } from '../transcription/export.js'
import { createTranslation, getTranslation, getTranslationProgress, listTranslations, translationProviderPreview, cancelTranslation, retryTranslation, listTranslationVersions, listTranslationSegments, editTranslationSegment, exportTranslation } from './service.js'
import { TranslationError, uuid, parseTranslation as parse, translationCreateSchema, translationEditSchema, translationListQuerySchema, translationSegmentQuerySchema, translationExportQuerySchema } from './schema.js'
const projectParams = z.object({ projectId: uuid }).strict(), runParams = z.object({ id: uuid }).strict(), segmentParams = z.object({ id: uuid, segmentId: uuid }).strict(), empty = z.object({}).strict()
/** Fastify plugin scope keeps translation errors separate from the application's other handlers. */
export async function registerTranslationRoutes(app: FastifyInstance): Promise<void> {
 app.setErrorHandler<FastifyError>((error, request, reply) => {
  if (error instanceof TranslationError || error instanceof AiGatewayError || error instanceof TranslationAdapterError) {
   const status = error instanceof TranslationAdapterError ? error.status === 429 ? 429 : 503 : error.status
   if (status === 503) reply.header('retry-after', '2')
   return reply.code(status).send({ error: error.code })
  }
  if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
  if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_TRANSLATION_REQUEST' })
  request.log.error({ code: 'TRANSLATION_INTERNAL_ERROR' }, 'Translation request failed')
  return reply.code(500).send({ error: 'TRANSLATION_INTERNAL_ERROR' })
 })
 const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `translation:${request.ip}` } }
 const read = { bodyLimit: 16384, preHandler: [requireAuth], config }, write = { bodyLimit: 262144, preHandler: [requireAuth, requireCsrf], config }
 const projectPath = '/api/v1/projects/:projectId/translations', runPath = '/api/v1/translations/:id'
 app.get(`${projectPath}/provider-preview`, read, async (r) => ({ provider: await translationProviderPreview(r.user!.id, parse(projectParams, r.params).projectId) }))
 app.post(projectPath, write, async (r, reply) => { const run = await createTranslation(r.user!.id, parse(projectParams, r.params).projectId, parse(uuid, r.headers['idempotency-key']), parse(translationCreateSchema, r.body)); return reply.code(201).send({ run }) })
 app.get(projectPath, read, async (r) => { const q = parse(translationListQuerySchema, r.query); return listTranslations(r.user!.id, parse(projectParams, r.params).projectId, q.page, q.pageSize, q.state) })
 app.get(runPath, read, async (r) => ({ run: await getTranslation(r.user!.id, parse(runParams, r.params).id) }))
 app.get(`${runPath}/progress`, read, async (r) => ({ run: await getTranslationProgress(r.user!.id, parse(runParams, r.params).id) }))
 app.post(`${runPath}/cancel`, write, async (r) => { parse(empty, r.body ?? {}); return { run: await cancelTranslation(r.user!.id, parse(runParams, r.params).id) } })
 app.post(`${runPath}/retry`, write, async (r) => { parse(empty, r.body ?? {}); return { run: await retryTranslation(r.user!.id, parse(runParams, r.params).id) } })
 app.get(`${runPath}/versions`, read, async (r) => listTranslationVersions(r.user!.id, parse(runParams, r.params).id))
 app.get(`${runPath}/segments`, read, async (r) => { const q = parse(translationSegmentQuerySchema, r.query); return listTranslationSegments(r.user!.id, parse(runParams, r.params).id, q.page, q.pageSize, q.version) })
 app.patch(`${runPath}/segments/:segmentId`, write, async (r) => { const p = parse(segmentParams, r.params); return editTranslationSegment(r.user!.id, p.id, p.segmentId, parse(translationEditSchema, r.body)) })
 app.get(`${runPath}/export`, read, async (r, reply) => { const q = parse(translationExportQuerySchema, r.query), result = await exportTranslation(r.user!.id, parse(runParams, r.params).id, q.format, q.version); return reply.header('content-type', TRANSCRIPT_EXPORT_MIME_TYPES[q.format]).header('content-disposition', `attachment; filename="translation-${result.version}.${TRANSCRIPT_EXPORT_EXTENSIONS[q.format]}"`).send(result.body) })
}
