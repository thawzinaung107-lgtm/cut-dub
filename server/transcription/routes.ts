import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { languageCodeSchema } from '../../shared/transcription.js'
import {
  cancelTranscription, createTranscription, editSegment, estimateTranscription, exportTranscription, getTranscription, getTranscriptionProgress,
  listSegments, listTranscriptions, listVersions, retryTranscription, retryTranscriptionChunk, restoreVersion, resumeTranscription,
  TranscriptionError, transcriptSegmentEditRequestSchema, transcriptionCreateSchema, transcriptExportQuerySchema,
  transcriptionListQuerySchema, transcriptSegmentQuerySchema,
} from './service.js'
import { TRANSCRIPT_EXPORT_EXTENSIONS, TRANSCRIPT_EXPORT_MIME_TYPES } from './export.js'

const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const projectParams = z.object({ projectId: uuid }).strict()
const runParams = z.object({ id: uuid }).strict()
const chunkParams = z.object({ id: uuid, chunkId: uuid }).strict()
const segmentParams = z.object({ id: uuid, segmentId: uuid }).strict()
const versionParams = z.object({ id: uuid, versionId: uuid }).strict()
const emptyBody = z.object({}).strict()
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new TranscriptionError(400, 'INVALID_TRANSCRIPT_REQUEST')
  return parsed.data
}

/** Authenticated transcription HTTP boundary; registration is intentionally owned by app wiring. */
export async function registerTranscriptionRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof TranscriptionError) {
      if (error.status === 503) reply.header('retry-after', '2')
      return reply.code(error.status).send({ error: error.code })
    }
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    if (error.statusCode === 400 || error.statusCode === 415) return reply.code(400).send({ error: 'INVALID_TRANSCRIPT_REQUEST' })
    request.log.error({ code: 'TRANSCRIPT_INTERNAL_ERROR' }, 'Transcription request failed')
    return reply.code(500).send({ error: 'TRANSCRIPT_INTERNAL_ERROR' })
  })
  const config = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `transcription:${request.ip}` } }
  const read = { bodyLimit: 16384, preHandler: [requireAuth], config }
  const write = { bodyLimit: 16384, preHandler: [requireAuth, requireCsrf], config }
  const projectPath = '/api/v1/projects/:projectId/transcriptions'
  const runPath = '/api/v1/transcriptions/:id'

  app.post(projectPath, write, async (request, reply) => {
    const { projectId } = parse(projectParams, request.params)
    const key = parse(uuid, request.headers['idempotency-key'])
    const body = parse(transcriptionCreateSchema, request.body)
    return reply.code(201).send(await createTranscription(request.user!.id, projectId, key, body))
  })
  app.get(`${projectPath}/estimate`, read, async (request) => {
    const { projectId } = parse(projectParams, request.params)
    const query = parse(z.object({ pipelineRunId: uuid, language: languageCodeSchema.nullish() }).strict(), request.query)
    return estimateTranscription(request.user!.id, projectId, query.pipelineRunId, query.language ?? null)
  })
  app.get(projectPath, read, async (request) => {
    const { projectId } = parse(projectParams, request.params)
    const query = parse(transcriptionListQuerySchema, request.query)
    return listTranscriptions(request.user!.id, projectId, query.page, query.pageSize, query.state)
  })
  app.get(runPath, read, async (request) => getTranscription(request.user!.id, parse(runParams, request.params).id))
  app.get(`${runPath}/progress`, read, async (request) => getTranscriptionProgress(request.user!.id, parse(runParams, request.params).id))
  app.post(`${runPath}/cancel`, write, async (request) => {
    parse(emptyBody, request.body ?? {})
    return cancelTranscription(request.user!.id, parse(runParams, request.params).id)
  })
  app.post(`${runPath}/retry`, write, async (request) => {
    parse(emptyBody, request.body ?? {})
    return retryTranscription(request.user!.id, parse(runParams, request.params).id)
  })
  app.post(`${runPath}/resume`, write, async (request) => {
    parse(emptyBody, request.body ?? {})
    return resumeTranscription(request.user!.id, parse(runParams, request.params).id)
  })
  app.post(`${runPath}/chunks/:chunkId/retry`, write, async (request) => {
    const { id, chunkId } = parse(chunkParams, request.params)
    parse(emptyBody, request.body ?? {})
    return retryTranscriptionChunk(request.user!.id, id, chunkId)
  })
  app.get(`${runPath}/versions`, read, async (request) => listVersions(request.user!.id, parse(runParams, request.params).id))
  app.get(`${runPath}/segments`, read, async (request) => {
    const query = parse(transcriptSegmentQuerySchema, request.query)
    return listSegments(request.user!.id, parse(runParams, request.params).id, query.version, query.page, query.pageSize)
  })
  app.patch(`${runPath}/segments/:segmentId`, write, async (request) => {
    const { id, segmentId } = parse(segmentParams, request.params)
    const body = parse(transcriptSegmentEditRequestSchema, request.body)
    return editSegment(request.user!.id, id, segmentId, body)
  })
  app.post(`${runPath}/versions/:versionId/restore`, write, async (request) => {
    const { id, versionId } = parse(versionParams, request.params)
    parse(emptyBody, request.body ?? {})
    return restoreVersion(request.user!.id, id, versionId)
  })
  app.get(`${runPath}/export`, read, async (request, reply) => {
    const id = parse(runParams, request.params).id
    const query = parse(transcriptExportQuerySchema, request.query)
    const result = await exportTranscription(request.user!.id, id, query.format, query.version)
    const extension = TRANSCRIPT_EXPORT_EXTENSIONS[query.format]
    reply.header('content-type', TRANSCRIPT_EXPORT_MIME_TYPES[query.format])
    reply.header('content-disposition', `attachment; filename="transcript-${result.version}.${extension}"`)
    return reply.send(result.body)
  })
}
