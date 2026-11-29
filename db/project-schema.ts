import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { projectTypes, type PersistedProjectState, type ProjectSettings, type ProjectType } from '../shared/projects.js'
import { users } from './schema.js'

export const projectType = pgEnum('project_type', projectTypes)
export const projectWorkflowStatus = pgEnum('project_workflow_status', ['draft', 'in_progress', 'ready'])
export const projectActivityType = pgEnum('project_activity_type', ['created', 'updated', 'duplicated', 'archived', 'unarchived', 'deleted', 'restored', 'draft_saved', 'revision_restored', 'opened'])
const utc = (name: string) => timestamp(name, { withTimezone: true })

export const projects = pgTable('projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  type: projectType('type').notNull(),
  status: projectWorkflowStatus('status').notNull().default('draft'),
  revision: integer('revision').notNull().default(1),
  createdAt: utc('created_at').notNull().defaultNow(),
  updatedAt: utc('updated_at').notNull().defaultNow(),
  lastOpenedAt: utc('last_opened_at'),
  archivedAt: utc('archived_at'),
  deletedAt: utc('deleted_at'),
}, (table) => [
  check('projects_title_length', sql`char_length(btrim(${table.title})) between 1 and 160`),
  check('projects_description_length', sql`${table.description} is null or char_length(${table.description}) <= 2000`),
  check('projects_positive_revision', sql`${table.revision} > 0`),
  index('projects_owner_updated_idx').on(table.ownerId, table.updatedAt, table.id),
  index('projects_owner_created_idx').on(table.ownerId, table.createdAt, table.id),
  index('projects_owner_title_idx').on(table.ownerId, table.title, table.id),
  index('projects_owner_opened_idx').on(table.ownerId, table.lastOpenedAt, table.id),
  index('projects_owner_lifecycle_idx').on(table.ownerId, table.deletedAt, table.archivedAt),
  index('projects_owner_type_status_idx').on(table.ownerId, table.type, table.status),
])

export const projectSettings = pgTable('project_settings', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  sourceLanguage: text('source_language').notNull().default('auto'),
  targetLanguage: text('target_language').notNull().default('my'),
  aspectRatio: text('aspect_ratio').notNull().default('9:16'),
  resolution: text('resolution').notNull().default('1080p'),
}, (table) => [
  check('project_settings_source_language', sql`${table.sourceLanguage} in ('en', 'my', 'auto')`),
  check('project_settings_target_language', sql`${table.targetLanguage} in ('en', 'my')`),
  check('project_settings_aspect_ratio', sql`${table.aspectRatio} in ('9:16', '16:9', '1:1')`),
  check('project_settings_resolution', sql`${table.resolution} in ('720p', '1080p', '2160p')`),
])

export const projectDrafts = pgTable('project_drafts', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  state: jsonb('state').$type<PersistedProjectState>().notNull(),
  updatedAt: utc('updated_at').notNull().defaultNow(),
}, (table) => [check('project_drafts_schema_version', sql`jsonb_typeof(${table.state}) = 'object' and ${table.state} @> '{"schemaVersion":1}'::jsonb`)])

export interface RevisionSnapshot {
  title: string
  description: string | null
  type: ProjectType
  status: 'draft' | 'in_progress' | 'ready'
  settings: ProjectSettings
  state: PersistedProjectState
}
export const projectRevisions = pgTable('project_revisions', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  revision: integer('revision').notNull(),
  snapshot: jsonb('snapshot').$type<RevisionSnapshot>().notNull(),
  createdAt: utc('created_at').notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.revision] }),
  check('project_revisions_positive_revision', sql`${table.revision} > 0`),
  check('project_revisions_snapshot_object', sql`jsonb_typeof(${table.snapshot}) = 'object'`),
])

export const projectActivity = pgTable('project_activity', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  eventType: projectActivityType('event_type').notNull(),
  revision: integer('revision').notNull(),
  createdAt: utc('created_at').notNull().defaultNow(),
}, (table) => [
  check('project_activity_positive_revision', sql`${table.revision} > 0`),
  index('project_activity_project_created_idx').on(table.projectId, table.createdAt),
  index('project_activity_actor_created_idx').on(table.actorId, table.createdAt),
])

export const projectIdempotency = pgTable('project_idempotency', {
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  key: uuid('key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  responseStatus: integer('response_status').notNull(),
  responseBody: jsonb('response_body').notNull(),
  createdAt: utc('created_at').notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.key] }),
  check('project_idempotency_fingerprint', sql`${table.fingerprint} ~ '^[0-9a-f]{64}$'`),
  check('project_idempotency_response_status', sql`${table.responseStatus} between 200 and 499`),
])
