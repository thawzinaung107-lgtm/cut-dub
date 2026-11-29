import { sql } from 'drizzle-orm'
import { bigint, check, doublePrecision, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from './schema.js'
import { projects } from './project-schema.js'

const utc = (name: string) => timestamp(name, { withTimezone: true })
export const mediaType = pgEnum('media_type', ['video', 'audio', 'image'])
export const mediaUploadStatus = pgEnum('media_upload_status', ['pending', 'uploading', 'complete', 'aborted', 'rejected'])
export const mediaValidationStatus = pgEnum('media_validation_status', ['pending', 'pending_validation', 'rejected'])
export const mediaAccounts = pgTable('media_accounts', {
  ownerId: uuid('owner_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  usedBytes: bigint('used_bytes', { mode: 'number' }).notNull().default(0),
  reservedBytes: bigint('reserved_bytes', { mode: 'number' }).notNull().default(0),
  quotaBytes: bigint('quota_bytes', { mode: 'number' }).notNull(),
  activeUploads: integer('active_uploads').notNull().default(0),
}, (t) => [
  check('media_accounts_bytes', sql`${t.usedBytes} >= 0 and ${t.reservedBytes} >= 0 and ${t.quotaBytes} > 0 and ${t.usedBytes} + ${t.reservedBytes} <= ${t.quotaBytes}`),
  check('media_accounts_active', sql`${t.activeUploads} >= 0`),
])
export const mediaAssets = pgTable('media_assets', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  originalName: text('original_name').notNull(), displayName: text('display_name').notNull(),
  declaredMime: text('declared_mime').notNull(), verifiedMime: text('verified_mime'),
  size: bigint('size', { mode: 'number' }).notNull(), mediaType: mediaType('media_type').notNull(),
  uploadStatus: mediaUploadStatus('upload_status').notNull().default('pending'),
  validationStatus: mediaValidationStatus('validation_status').notNull().default('pending'),
  width: integer('width'), height: integer('height'), duration: doublePrecision('duration'),
  codecMetadata: jsonb('codec_metadata').$type<Record<string, unknown>>(), checksum: text('checksum').notNull(),
  finalKey: text('final_key').notNull(), finalEtag: text('final_etag'),
  createdAt: utc('created_at').notNull().defaultNow(), updatedAt: utc('updated_at').notNull().defaultNow(), deletedAt: utc('deleted_at'),
}, (t) => [
  check('media_assets_size', sql`${t.size} > 0 and ${t.size} <= 9007199254740991`),
  check('media_assets_names', sql`char_length(${t.originalName}) between 1 and 255 and char_length(btrim(${t.displayName})) between 1 and 255`),
  check('media_assets_checksum', sql`${t.checksum} ~ '^[A-Za-z0-9+/]{22}==$'`),
  check('media_assets_complete', sql`${t.uploadStatus} <> 'complete' or (${t.verifiedMime} is not null and ${t.finalEtag} is not null and ${t.validationStatus} = 'pending_validation')`),
  check('media_assets_dimensions', sql`(${t.width} is null or ${t.width} > 0) and (${t.height} is null or ${t.height} > 0) and (${t.duration} is null or ${t.duration} >= 0)`),
  uniqueIndex('media_assets_final_key_uidx').on(t.finalKey),
  index('media_assets_owner_created_idx').on(t.ownerId, t.createdAt, t.id),
])
export const projectMedia = pgTable('project_media', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  assetId: uuid('asset_id').notNull().references(() => mediaAssets.id, { onDelete: 'restrict' }),
  createdAt: utc('created_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.assetId] }), index('project_media_asset_idx').on(t.assetId)])
export const mediaUploads = pgTable('media_uploads', {
  id: uuid('id').defaultRandom().primaryKey(), ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  assetId: uuid('asset_id').notNull().references(() => mediaAssets.id, { onDelete: 'restrict' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'restrict' }),
  idempotencyKey: uuid('idempotency_key').notNull(), fingerprint: text('fingerprint').notNull(),
  mode: text('mode', { enum: ['single', 'multipart'] }).notNull(), status: mediaUploadStatus('status').notNull().default('pending'),
  stagingKey: text('staging_key').notNull(), providerUploadId: text('provider_upload_id'),
  partSize: integer('part_size').notNull(), partCount: integer('part_count').notNull(),
  accounting: text('accounting', { enum: ['reserved', 'used', 'released'] }).notNull().default('reserved'),
  lastUrlExpiresAt: utc('last_url_expires_at'), expiresAt: utc('expires_at').notNull(),
  createdAt: utc('created_at').notNull().defaultNow(), updatedAt: utc('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('media_uploads_owner_idempotency_uidx').on(t.ownerId, t.idempotencyKey),
  uniqueIndex('media_uploads_asset_uidx').on(t.assetId), uniqueIndex('media_uploads_staging_uidx').on(t.stagingKey),
  index('media_uploads_owner_status_idx').on(t.ownerId, t.status), index('media_uploads_project_created_idx').on(t.projectId, t.createdAt),
  check('media_uploads_mode', sql`${t.mode} in ('single','multipart')`),
  check('media_uploads_accounting', sql`${t.accounting} in ('reserved','used','released')`),
  check('media_uploads_fingerprint', sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
  check('media_uploads_parts', sql`${t.partSize} >= 5242880 and ${t.partCount} between 1 and 10000 and (${t.mode} <> 'single' or ${t.partCount} = 1)`),
  check('media_uploads_expiry', sql`${t.expiresAt} > ${t.createdAt}`),
  check('media_uploads_terminal_accounting', sql`(${t.status} not in ('complete','aborted','rejected') or ${t.accounting} <> 'reserved') and (${t.status} <> 'complete' or ${t.accounting} = 'used')`),
])
export const mediaUploadParts = pgTable('media_upload_parts', {
  uploadId: uuid('upload_id').notNull().references(() => mediaUploads.id, { onDelete: 'cascade' }),
  partNumber: integer('part_number').notNull(), size: integer('size').notNull(), checksum: text('checksum').notNull(), etag: text('etag'),
}, (t) => [
  primaryKey({ columns: [t.uploadId, t.partNumber] }),
  check('media_upload_parts_bounds', sql`${t.partNumber} between 1 and 10000 and ${t.size} > 0`),
  check('media_upload_parts_checksum', sql`${t.checksum} ~ '^[A-Za-z0-9+/]{22}==$'`),
])
export const mediaEvents = pgTable('media_events', {
  id: uuid('id').defaultRandom().primaryKey(), ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  assetId: uuid('asset_id').notNull().references(() => mediaAssets.id, { onDelete: 'cascade' }),
  uploadId: uuid('upload_id').references(() => mediaUploads.id, { onDelete: 'cascade' }),
  eventType: text('event_type').notNull(), createdAt: utc('created_at').notNull().defaultNow(),
}, (t) => [
  check('media_events_type', sql`${t.eventType} in ('initialized','multipart_created','url_issued','part_verified','completed','aborted','rejected','renamed','unlinked','deletion_requested')`),
  index('media_events_owner_created_idx').on(t.ownerId, t.createdAt), index('media_events_asset_idx').on(t.assetId),
])
