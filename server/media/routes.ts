import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import type { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { getMediaLimits, StorageError } from '../storage/index.js'
import { abortUpload, acknowledgePart, assetUrl, completeUpload, createMultipart, deleteAsset, getAsset, getUpload, getUsage, initialize, issueUploadUrl, listMedia, MediaError, renameAsset, unlinkAsset } from './service.js'
import { emptyBody, idParams, initBody, listQuery, partBody, partParams, playbackBody, projectParams, renameBody, unlinkParams, urlBody, uuid } from './validation.js'

function parse<T>(schema: z.ZodType<T>, value: unknown, code = 'INVALID_MEDIA_REQUEST'): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new MediaError(400, code)
  return result.data
}
export async function registerMediaRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof MediaError) {
      if (error.code === 'MEDIA_COMPLETION_BUSY' || error.code === 'MEDIA_BUSY') reply.header('retry-after', '1')
      return reply.code(error.status).send({ error: error.code })
    }
    if (error instanceof StorageError) return reply.code(error.code === 'STORAGE_UNAVAILABLE' ? 503 : 409).send({ error: error.code })
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: 'MEDIA_TOO_LARGE' })
    if (error.statusCode === 400) return reply.code(400).send({ error: 'INVALID_MEDIA_REQUEST' })
    if (error.statusCode === 415) return reply.code(415).send({ error: 'UNSUPPORTED_MEDIA_TYPE' })
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    // Storage/SDK errors may contain signed capabilities; never log their raw payload.
    request.log.error({ code: 'MEDIA_INTERNAL_ERROR' }, 'Media request failed')
    return reply.code(500).send({ error: 'MEDIA_INTERNAL_ERROR' })
  })
  // Route overrides use a separate key so part traffic cannot consume the auth/project bucket.
  const config = { rateLimit: { max: 600, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `media:${request.ip}` } }
  const read = { bodyLimit: 8192, preHandler: [requireAuth], config }
  const write = { bodyLimit: 8192, preHandler: [requireAuth, requireCsrf], config }
  const media = '/api/v1/media'
  app.get(`${media}/config`, read, async () => ({ ...getMediaLimits(), cancellationPolicy: 'single_put_quarantines_reserved_bytes' }))
  app.get(`${media}/usage`, read, async (request) => getUsage(request.user!.id))
  app.post('/api/v1/projects/:projectId/media/uploads', write, async (request, reply) => {
    const { projectId } = parse(projectParams, request.params, 'INVALID_PROJECT_ID')
    const key = parse(uuid, request.headers['idempotency-key'], 'INVALID_IDEMPOTENCY_KEY')
    const upload = await initialize(request.user!.id, projectId, key, parse(initBody, request.body))
    return reply.code(201).send(upload)
  })
  app.get('/api/v1/projects/:projectId/media', read, async (request) => {
    const { projectId } = parse(projectParams, request.params, 'INVALID_PROJECT_ID')
    const { page, pageSize } = parse(listQuery, request.query)
    return listMedia(request.user!.id, projectId, page, pageSize)
  })
  app.delete('/api/v1/projects/:projectId/media/:assetId', write, async (request) => {
    const { projectId, assetId } = parse(unlinkParams, request.params)
    parse(emptyBody, request.body ?? {})
    return unlinkAsset(request.user!.id, projectId, assetId)
  })
  app.get(`${media}/uploads/:id`, read, async (request) => getUpload(request.user!.id, parse(idParams, request.params, 'INVALID_UPLOAD_ID').id))
  app.post(`${media}/uploads/:id/multipart`, write, async (request) => {
    const { id } = parse(idParams, request.params, 'INVALID_UPLOAD_ID')
    parse(emptyBody, request.body)
    return createMultipart(request.user!.id, id)
  })
  app.post(`${media}/uploads/:id/url`, write, async (request) => issueUploadUrl(request.user!.id, parse(idParams, request.params, 'INVALID_UPLOAD_ID').id, parse(urlBody, request.body)))
  app.post(`${media}/uploads/:id/parts/:partNumber`, write, async (request) => {
    const { id, partNumber } = parse(partParams, request.params)
    return acknowledgePart(request.user!.id, id, partNumber, parse(partBody, request.body).etag)
  })
  app.post(`${media}/uploads/:id/complete`, write, async (request) => {
    const { id } = parse(idParams, request.params, 'INVALID_UPLOAD_ID')
    parse(emptyBody, request.body)
    return completeUpload(request.user!.id, id)
  })
  app.post(`${media}/uploads/:id/abort`, write, async (request) => {
    const { id } = parse(idParams, request.params, 'INVALID_UPLOAD_ID')
    parse(emptyBody, request.body)
    return abortUpload(request.user!.id, id)
  })
  app.get(`${media}/:id`, read, async (request) => getAsset(request.user!.id, parse(idParams, request.params, 'INVALID_MEDIA_ID').id))
  app.post(`${media}/:id/url`, write, async (request) => assetUrl(request.user!.id, parse(idParams, request.params, 'INVALID_MEDIA_ID').id, parse(playbackBody, request.body).disposition))
  app.patch(`${media}/:id`, write, async (request) => renameAsset(request.user!.id, parse(idParams, request.params, 'INVALID_MEDIA_ID').id, parse(renameBody, request.body).displayName))
  app.delete(`${media}/:id`, write, async (request) => {
    const { id } = parse(idParams, request.params, 'INVALID_MEDIA_ID')
    parse(emptyBody, request.body ?? {})
    return deleteAsset(request.user!.id, id)
  })
}
