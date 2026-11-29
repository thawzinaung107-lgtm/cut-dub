import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { changeLifecycle, createProject, duplicateProject, getProject, listProjects, listRevisions, markOpened, mutate, ProjectError, requestFingerprint, restoreRevision, saveDraft, updateMetadata, type LifecycleAction } from './service.js'
import { createProjectSchema, duplicateSchema, expectedRevisionSchema, idempotencyKeySchema, listProjectsSchema, metadataSchema, openedSchema, projectParamsSchema, revisionParamsSchema, saveDraftSchema } from './validation.js'

const base = '/api/v1/projects'
const bodyLimit = 1024 * 1024
function parse<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new ProjectError(400, code)
  return result.data
}
function owner(request: FastifyRequest): string {
  // requireAuth always runs before route handlers.
  return request.user!.id
}
function projectId(request: FastifyRequest): string {
  return parse(projectParamsSchema, request.params, 'INVALID_PROJECT_ID').id
}
async function execute(request: FastifyRequest, reply: FastifyReply, operation: Parameters<typeof mutate>[3]) {
  const key = parse(idempotencyKeySchema, request.headers['idempotency-key'], 'INVALID_IDEMPOTENCY_KEY').toLowerCase()
  const fingerprint = requestFingerprint(request.method, request.url.split('?')[0], request.body)
  const result = await mutate(owner(request), key, fingerprint, operation)
  return reply.code(result.status).send(result.body)
}

export async function registerProjectRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof ProjectError) {
      if (error.code === 'MEDIA_BUSY') reply.header('retry-after', '1')
      return reply.code(error.status).send({ error: error.code })
    }
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: 'PROJECT_BODY_TOO_LARGE' })
    if (error.statusCode === 400) return reply.code(400).send({ error: 'INVALID_REQUEST' })
    if (error.statusCode === 415) return reply.code(415).send({ error: 'UNSUPPORTED_MEDIA_TYPE' })
    if (error.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED' })
    request.log.error({ err: error }, 'Project request failed')
    return reply.code(500).send({ error: 'PROJECT_INTERNAL_ERROR' })
  })
  const read = { bodyLimit, preHandler: [requireAuth] }
  const write = { bodyLimit, preHandler: [requireAuth, requireCsrf] }

  app.get(base, read, async (request) => {
    const query = parse(listProjectsSchema, request.query, 'INVALID_PROJECT_QUERY')
    return listProjects(owner(request), query)
  })
  app.post(base, write, async (request, reply) => {
    const input = parse(createProjectSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => createProject(tx, owner(request), input))
  })
  app.get(`${base}/:id`, read, async (request) => getProject(owner(request), projectId(request)))
  app.patch(`${base}/:id`, write, async (request, reply) => {
    const id = projectId(request)
    const input = parse(metadataSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => updateMetadata(tx, owner(request), id, input))
  })
  app.post(`${base}/:id/duplicate`, write, async (request, reply) => {
    const id = projectId(request)
    const input = parse(duplicateSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => duplicateProject(tx, owner(request), id, input))
  })
  for (const action of ['archive', 'unarchive', 'restore'] as const) {
    app.post(`${base}/:id/${action}`, write, async (request, reply) => lifecycle(request, reply, action))
  }
  async function lifecycle(request: FastifyRequest, reply: FastifyReply, action: LifecycleAction) {
    const id = projectId(request)
    const input = parse(expectedRevisionSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => changeLifecycle(tx, owner(request), id, input.expectedRevision, action))
  }
  app.delete(`${base}/:id`, write, async (request, reply) => lifecycle(request, reply, 'delete'))
  app.post(`${base}/:id/opened`, write, async (request, reply) => {
    const id = projectId(request)
    parse(openedSchema, request.body ?? {}, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => markOpened(tx, owner(request), id))
  })
  app.get(`${base}/:id/draft`, read, async (request) => getProject(owner(request), projectId(request)))
  app.put(`${base}/:id/draft`, write, async (request, reply) => {
    const id = projectId(request)
    const input = parse(saveDraftSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => saveDraft(tx, owner(request), id, input))
  })
  app.get(`${base}/:id/revisions`, read, async (request) => listRevisions(owner(request), projectId(request)))
  app.post(`${base}/:id/revisions/:revision/restore`, write, async (request, reply) => {
    const params = parse(revisionParamsSchema, request.params, 'INVALID_REVISION_ID')
    const input = parse(expectedRevisionSchema, request.body, 'INVALID_PROJECT_BODY')
    return execute(request, reply, (tx) => restoreRevision(tx, owner(request), params.id, params.revision, input.expectedRevision))
  })
}
