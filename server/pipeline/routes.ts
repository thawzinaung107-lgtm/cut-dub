import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { PRESETS, pipelineCreateSchema, pipelineListQuerySchema, rerunStageSchema, type PipelinePreset } from '../../shared/pipeline.js'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { PipelineError, cancelPipeline, createPipeline, getPipeline, getPipelineHistory, getPipelineManifest, listPipelines, retryPipeline, resumePipeline } from './service.js'

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const projectParams = z.object({ projectId: uuid }).strict()
const runParams = z.object({ id: uuid }).strict()
const emptyBody = z.object({}).strict()
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new PipelineError(400, 'INVALID_PIPELINE_REQUEST')
  return result.data
}

function presetSummary(preset: PipelinePreset) {
  const definition = PRESETS[preset]
  return {
    preset, version: definition.version,
    requiredStages: definition.stages.filter((stage) => stage.required).map((stage) => stage.kind),
    optionalStages: definition.stages.filter((stage) => !stage.required).map((stage) => stage.kind),
    stages: definition.stages.map((stage) => ({ kind: stage.kind, required: stage.required, weight: stage.weight, dependsOn: stage.dependsOn, conditional: stage.condition !== null })),
  }
}

export async function registerPipelineRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof PipelineError) { if (error.status === 503) reply.header('retry-after', '2'); return reply.code(error.status).send({ error: error.code }) }
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_PIPELINE_REQUEST' })
    request.log.error({ code: 'PIPELINE_INTERNAL_ERROR' }, 'Pipeline request failed')
    return reply.code(500).send({ error: 'PIPELINE_INTERNAL_ERROR' })
  })
  const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `pipeline:${request.ip}` } }
  const read = { bodyLimit: 16384, preHandler: [requireAuth], config }
  const write = { bodyLimit: 16384, preHandler: [requireAuth, requireCsrf], config }
  const projectPath = '/api/v1/projects/:projectId/pipelines'
  const runPath = '/api/v1/pipelines/:id'
  app.get('/api/v1/pipelines/catalogue', read, async () => ({ presets: (Object.keys(PRESETS) as PipelinePreset[]).map(presetSummary), limits: { maxActivePipelines: 1, maxQueuedPipelines: 32, concurrency: 1, maxDurationSeconds: 7200, maxInputBytes: 2 * 1024 * 1024 * 1024 } }))
  app.post(projectPath, write, async (request, reply) => {
    const { projectId } = parse(projectParams, request.params)
    const key = parse(uuid, request.headers['idempotency-key'])
    const body = parse(pipelineCreateSchema, request.body)
    return reply.code(201).send(await createPipeline(request.user!.id, projectId, key, body))
  })
  app.get(projectPath, read, async (request) => {
    const { projectId } = parse(projectParams, request.params)
    const query = parse(pipelineListQuerySchema, request.query)
    return listPipelines(request.user!.id, projectId, query.page, query.pageSize, query.state)
  })
  app.get('/api/v1/pipelines', read, async (request) => {
    const query = parse(pipelineListQuerySchema, request.query)
    return listPipelines(request.user!.id, null, query.page, query.pageSize, query.state)
  })
  app.get(runPath, read, async (request) => getPipeline(request.user!.id, parse(runParams, request.params).id))
  app.get(`${runPath}/progress`, read, async (request) => getPipeline(request.user!.id, parse(runParams, request.params).id))
  app.get(`${runPath}/history`, read, async (request) => getPipelineHistory(request.user!.id, parse(runParams, request.params).id))
  app.get(`${runPath}/manifest`, read, async (request) => getPipelineManifest(request.user!.id, parse(runParams, request.params).id))
  app.post(`${runPath}/cancel`, write, async (request) => { parse(emptyBody, request.body ?? {}); return cancelPipeline(request.user!.id, parse(runParams, request.params).id) })
  app.post(`${runPath}/retry`, write, async (request) => { const body = parse(rerunStageSchema, request.body ?? {}); return retryPipeline(request.user!.id, parse(runParams, request.params).id, body.stage ? [body.stage] : undefined) })
  app.post(`${runPath}/resume`, write, async (request) => { parse(emptyBody, request.body ?? {}); return resumePipeline(request.user!.id, parse(runParams, request.params).id) })
}
