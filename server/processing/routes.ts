import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { processingInputSchema, processingTypeSchema } from '../../shared/processing.js'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { artifactUrl, cancelJob, createJob, getJob, getResults, listArtifacts, listJobs, ProcessingError, retryJob } from './service.js'

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const projectParams = z.object({ projectId: uuid })
const jobParams = z.object({ id: uuid })
const artifactParams = z.object({ id: uuid, artifactId: uuid })
const createBody = z.object({ assetId: uuid, type: processingTypeSchema, config: processingInputSchema.optional() }).strict()
const emptyBody = z.object({}).strict()
const listQuery = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }).strict()
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new ProcessingError(400, 'INVALID_PROCESSING_REQUEST')
  return result.data
}

export async function registerProcessingRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof ProcessingError) {
      if (error.status === 503) reply.header('retry-after', '2')
      return reply.code(error.status).send({ error: error.code })
    }
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    if (error.statusCode === 413) return reply.code(413).send({ error: 'INVALID_PROCESSING_REQUEST' })
    if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_PROCESSING_REQUEST' })
    request.log.error({ code: 'PROCESSING_INTERNAL_ERROR' }, 'Processing request failed')
    return reply.code(500).send({ error: 'PROCESSING_INTERNAL_ERROR' })
  })
  const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `processing:${request.ip}` } }
  const read = { bodyLimit: 2048, preHandler: [requireAuth], config }
  const write = { bodyLimit: 2048, preHandler: [requireAuth, requireCsrf], config }
  const projectPath = '/api/v1/projects/:projectId/processing-jobs'
  const jobPath = '/api/v1/processing-jobs/:id'
  app.post(projectPath, write, async (request, reply) => {
    const { projectId } = parse(projectParams, request.params)
    const { assetId, type, config } = parse(createBody, request.body)
    const key = parse(uuid, request.headers['idempotency-key'])
    return reply.code(201).send(await createJob(request.user!.id, projectId, assetId, key, type, config))
  })
  app.get(projectPath, read, async (request) => {
    const { projectId } = parse(projectParams, request.params)
    const { page, pageSize } = parse(listQuery, request.query)
    return listJobs(request.user!.id, projectId, page, pageSize)
  })
  app.get(jobPath, read, async (request) => getJob(request.user!.id, parse(jobParams, request.params).id))
  app.get(`${jobPath}/results`, read, async (request) => getResults(request.user!.id, parse(jobParams, request.params).id))
  app.get(`${jobPath}/artifacts`, read, async (request) => {
    const { page, pageSize } = parse(listQuery, request.query)
    return listArtifacts(request.user!.id, parse(jobParams, request.params).id, page, pageSize)
  })
  app.get(`${jobPath}/artifacts/:artifactId/url`, read, async (request) => {
    const { id, artifactId } = parse(artifactParams, request.params)
    return artifactUrl(request.user!.id, id, artifactId)
  })
  app.post(`${jobPath}/cancel`, write, async (request) => {
    parse(emptyBody, request.body)
    return cancelJob(request.user!.id, parse(jobParams, request.params).id)
  })
  app.post(`${jobPath}/retry`, write, async (request) => {
    parse(emptyBody, request.body)
    return retryJob(request.user!.id, parse(jobParams, request.params).id)
  })
}
