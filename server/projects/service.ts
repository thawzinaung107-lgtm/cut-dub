import { createHash } from 'node:crypto'
import { and, asc, count, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { db } from '../../db/client.js'
import { projectActivity, projectDrafts, projectIdempotency, projectRevisions, projects, projectSettings, type RevisionSnapshot } from '../../db/project-schema.js'
import { defaultProjectState, defaultSettings, settingsSchema, type Project, type ProjectDetail, type SaveDraft } from '../../shared/projects.js'
import type { ListProjectsQuery, MetadataUpdate } from './validation.js'
import { duplicateProjectMedia, validateProjectSource } from '../media/service.js'

// All writes, snapshots, activity and replay responses commit together.
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type ProjectRow = typeof projects.$inferSelect
type ActivityType = typeof projectActivity.$inferInsert.eventType
export interface MutationResult { status: number; body: unknown }
export class ProjectError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 503, public readonly code: string) { super(code) }
}
function serializeProject(row: ProjectRow): Project {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), lastOpenedAt: row.lastOpenedAt?.toISOString() ?? null, archivedAt: row.archivedAt?.toISOString() ?? null, deletedAt: row.deletedAt?.toISOString() ?? null }
}

async function ownedProject(tx: Transaction, ownerId: string, id: string, lock = false): Promise<ProjectRow> {
  const query = tx.select().from(projects).where(and(eq(projects.id, id), eq(projects.ownerId, ownerId)))
  const [project] = await (lock ? query.for('update') : query)
  if (!project) throw new ProjectError(404, 'PROJECT_NOT_FOUND')
  return project
}

async function detail(tx: Transaction, row: ProjectRow): Promise<ProjectDetail> {
  const [settings] = await tx.select().from(projectSettings).where(eq(projectSettings.projectId, row.id))
  const [draft] = await tx.select().from(projectDrafts).where(eq(projectDrafts.projectId, row.id))
  if (!settings || !draft) throw new Error('Project persistence invariant failed')
  const { projectId: _projectId, ...values } = settings
  return { project: serializeProject(row), settings: settingsSchema.parse(values), state: draft.state }
}

function requireRevision(row: ProjectRow, expected: number): void {
  if (row.revision !== expected) throw new ProjectError(409, 'REVISION_CONFLICT')
  if (row.revision >= 2147483647) throw new ProjectError(409, 'REVISION_LIMIT_REACHED')
}
function requireEditable(row: ProjectRow): void {
  if (row.deletedAt) throw new ProjectError(409, 'PROJECT_DELETED')
  if (row.archivedAt) throw new ProjectError(409, 'PROJECT_ARCHIVED')
}

async function record(tx: Transaction, value: ProjectDetail, eventType: ActivityType): Promise<void> {
  const { project, settings, state } = value
  const snapshot: RevisionSnapshot = { title: project.title, description: project.description, type: project.type, status: project.status, settings, state }
  await tx.insert(projectRevisions).values({ projectId: project.id, revision: project.revision, snapshot })
  await tx.delete(projectRevisions).where(and(eq(projectRevisions.projectId, project.id), lt(projectRevisions.revision, project.revision - 29)))
  await tx.insert(projectActivity).values({ projectId: project.id, actorId: project.ownerId, eventType, revision: project.revision })
}

async function replaceContent(tx: Transaction, id: string, settings: ProjectDetail['settings'], state: ProjectDetail['state']): Promise<void> {
  await tx.update(projectSettings).set(settings).where(eq(projectSettings.projectId, id))
  await tx.update(projectDrafts).set({ state, updatedAt: new Date() }).where(eq(projectDrafts.projectId, id))
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(',')}}`
}

export function requestFingerprint(method: string, path: string, body: unknown): string {
  return createHash('sha256').update(canonical({ method, path, body: body ?? {} })).digest('hex')
}

export async function mutate(ownerId: string, key: string, fingerprint: string, operation: (tx: Transaction) => Promise<MutationResult>): Promise<MutationResult> {
  try {
    return await db.transaction(async (tx) => {
      // Same-key retries must wait for the first result, even if creation takes
      // longer than the ordinary project-row contention budget.
      await tx.execute(sql`set local lock_timeout = '0'`)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${ownerId}:${key}`}, 0))`)
      await tx.execute(sql`set local lock_timeout = '250ms'`)
      const [previous] = await tx.select().from(projectIdempotency).where(and(eq(projectIdempotency.ownerId, ownerId), eq(projectIdempotency.key, key)))
      if (previous) {
        if (previous.fingerprint !== fingerprint) return { status: 409, body: { error: 'IDEMPOTENCY_CONFLICT' } }
        return { status: previous.responseStatus, body: previous.responseBody }
      }
      let result: MutationResult
      try { result = await operation(tx) }
      catch (error) {
        if (!(error instanceof ProjectError)) throw error
        result = { status: error.status, body: { error: error.code } }
      }
      await tx.insert(projectIdempotency).values({ ownerId, key, fingerprint, responseStatus: result.status, responseBody: result.body })
      return result
    })
  } catch (error) {
    let cause: unknown = error
    while (cause instanceof Error) {
      if ('code' in cause && cause.code === '55P03') throw new ProjectError(503, 'MEDIA_BUSY')
      cause = 'cause' in cause ? cause.cause : undefined
    }
    throw error
  }
}
async function projectTransaction<T>(operation: (tx: Transaction) => Promise<T>, options?: Parameters<typeof db.transaction>[1]): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '250ms'`)
      return operation(tx)
    }, options)
  } catch (error) {
    let cause: unknown = error
    while (cause instanceof Error) {
      if ('code' in cause && cause.code === '55P03') throw new ProjectError(503, 'MEDIA_BUSY')
      cause = 'cause' in cause ? cause.cause : undefined
    }
    throw error
  }
}
export async function getProject(ownerId: string, id: string): Promise<ProjectDetail> {
  return projectTransaction(async (tx) => detail(tx, await ownedProject(tx, ownerId, id)), { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

export async function listProjects(ownerId: string, query: ListProjectsQuery) {
  const filters = [eq(projects.ownerId, ownerId)]
  if (query.view === 'trash') filters.push(isNotNull(projects.deletedAt))
  else {
    filters.push(isNull(projects.deletedAt))
    filters.push(query.view === 'archived' ? isNotNull(projects.archivedAt) : isNull(projects.archivedAt))
  }
  if (query.type) filters.push(eq(projects.type, query.type))
  if (query.status) filters.push(eq(projects.status, query.status))
  if (query.search) filters.push(sql`strpos(lower(${projects.title}), lower(${query.search})) > 0`)
  const column = { updated: projects.updatedAt, created: projects.createdAt, title: projects.title, opened: projects.lastOpenedAt }[query.sort]
  const order = query.direction === 'asc' ? asc(column) : desc(column)
  return db.transaction(async (tx) => {
    const [total] = await tx.select({ value: count() }).from(projects).where(and(...filters))
    const rows = await tx.select().from(projects).where(and(...filters)).orderBy(sql`${order} nulls last`, asc(projects.id)).limit(query.pageSize).offset((query.page - 1) * query.pageSize)
    return { projects: rows.map(serializeProject), total: total.value, page: query.page, pageSize: query.pageSize }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

export async function createProject(tx: Transaction, ownerId: string, input: { title: string; type: Project['type']; description?: string }): Promise<MutationResult> {
  const [row] = await tx.insert(projects).values({ ownerId, title: input.title, type: input.type, description: input.description ?? null }).returning()
  await tx.insert(projectSettings).values({ projectId: row.id, ...defaultSettings })
  await tx.insert(projectDrafts).values({ projectId: row.id, state: { ...defaultProjectState, screen: input.type === 'video_editor' ? 'editor' : 'create' } })
  const value = await detail(tx, row)
  await record(tx, value, 'created')
  return { status: 201, body: value }
}

export async function updateMetadata(tx: Transaction, ownerId: string, id: string, input: MetadataUpdate): Promise<MutationResult> {
  const row = await ownedProject(tx, ownerId, id, true)
  requireEditable(row)
  requireRevision(row, input.expectedRevision)
  const { expectedRevision: _expectedRevision, ...metadata } = input
  const [updated] = await tx.update(projects).set({ ...metadata, revision: row.revision + 1, updatedAt: new Date() }).where(eq(projects.id, id)).returning()
  const value = await detail(tx, updated)
  await record(tx, value, 'updated')
  return { status: 200, body: value }
}

export async function saveDraft(tx: Transaction, ownerId: string, id: string, input: SaveDraft): Promise<MutationResult> {
  const row = await ownedProject(tx, ownerId, id, true)
  requireEditable(row)
  requireRevision(row, input.expectedRevision)
  await validateProjectSource(tx, ownerId, id, input.state)
  const [updated] = await tx.update(projects).set({ title: input.title, description: input.description, status: input.status, revision: row.revision + 1, updatedAt: new Date() }).where(eq(projects.id, id)).returning()
  await replaceContent(tx, id, input.settings, input.state)
  const value = await detail(tx, updated)
  await record(tx, value, 'draft_saved')
  return { status: 200, body: value }
}

export async function duplicateProject(tx: Transaction, ownerId: string, id: string, input: { expectedRevision: number; title?: string }): Promise<MutationResult> {
  const source = await ownedProject(tx, ownerId, id, true)
  requireEditable(source)
  requireRevision(source, input.expectedRevision)
  const current = await detail(tx, source)
  const [row] = await tx.insert(projects).values({ ownerId, title: input.title ?? `${source.title.slice(0, 153)} (copy)`, description: source.description, type: source.type, status: source.status }).returning()
  await tx.insert(projectSettings).values({ projectId: row.id, ...current.settings })
  await tx.insert(projectDrafts).values({ projectId: row.id, state: current.state })
  await duplicateProjectMedia(tx, ownerId, id, row.id)
  const value = await detail(tx, row)
  await record(tx, value, 'duplicated')
  return { status: 201, body: value }
}

export type LifecycleAction = 'archive' | 'unarchive' | 'delete' | 'restore'
export async function changeLifecycle(tx: Transaction, ownerId: string, id: string, expectedRevision: number, action: LifecycleAction): Promise<MutationResult> {
  const row = await ownedProject(tx, ownerId, id, true)
  requireRevision(row, expectedRevision)
  if (action === 'restore') {
    if (!row.deletedAt) throw new ProjectError(409, 'PROJECT_NOT_DELETED')
  } else {
    if (row.deletedAt) throw new ProjectError(409, 'PROJECT_DELETED')
    if (action === 'archive' && row.archivedAt) throw new ProjectError(409, 'PROJECT_ARCHIVED')
    if (action === 'unarchive' && !row.archivedAt) throw new ProjectError(409, 'PROJECT_NOT_ARCHIVED')
  }
  const now = new Date()
  const changes = action === 'archive' ? { archivedAt: now } : action === 'unarchive' ? { archivedAt: null } : action === 'delete' ? { deletedAt: now } : { deletedAt: null }
  const [updated] = await tx.update(projects).set({ ...changes, revision: row.revision + 1, updatedAt: now }).where(eq(projects.id, id)).returning()
  const value = await detail(tx, updated)
  const events = { archive: 'archived', unarchive: 'unarchived', delete: 'deleted', restore: 'restored' } as const
  await record(tx, value, events[action])
  return { status: 200, body: value }
}

export async function markOpened(tx: Transaction, ownerId: string, id: string): Promise<MutationResult> {
  const row = await ownedProject(tx, ownerId, id, true)
  requireEditable(row)
  const [updated] = await tx.update(projects).set({ lastOpenedAt: new Date() }).where(eq(projects.id, id)).returning()
  await tx.insert(projectActivity).values({ projectId: id, actorId: ownerId, eventType: 'opened', revision: row.revision })
  return { status: 200, body: { project: serializeProject(updated) } }
}

export async function listRevisions(ownerId: string, id: string) {
  return db.transaction(async (tx) => {
    await ownedProject(tx, ownerId, id)
    const rows = await tx.select({ revision: projectRevisions.revision, createdAt: projectRevisions.createdAt }).from(projectRevisions).where(eq(projectRevisions.projectId, id)).orderBy(desc(projectRevisions.revision))
    return { revisions: rows.map((row) => ({ revision: row.revision, createdAt: row.createdAt.toISOString() })) }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

export async function restoreRevision(tx: Transaction, ownerId: string, id: string, revision: number, expectedRevision: number): Promise<MutationResult> {
  const row = await ownedProject(tx, ownerId, id, true)
  requireEditable(row)
  requireRevision(row, expectedRevision)
  const [saved] = await tx.select().from(projectRevisions).where(and(eq(projectRevisions.projectId, id), eq(projectRevisions.revision, revision)))
  if (!saved) throw new ProjectError(404, 'REVISION_NOT_FOUND')
  const { settings, state, ...metadata } = saved.snapshot
  await validateProjectSource(tx, ownerId, id, state)
  const [updated] = await tx.update(projects).set({ ...metadata, revision: row.revision + 1, updatedAt: new Date() }).where(eq(projects.id, id)).returning()
  await replaceContent(tx, id, settings, state)
  const value = await detail(tx, updated)
  await record(tx, value, 'revision_restored')
  return { status: 200, body: value }
}
