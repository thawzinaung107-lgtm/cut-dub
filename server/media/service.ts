import { createHash, randomUUID } from 'node:crypto'
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.js'
import { mediaAccounts, mediaAssets, mediaEvents, mediaUploadParts, mediaUploads, projectMedia } from '../../db/media-schema.js'
import { projectDrafts, projectRevisions, projects } from '../../db/project-schema.js'
import type { Asset, Upload } from '../../shared/media.js'
import type { PersistedProjectState } from '../../shared/projects.js'
import { ProjectError } from '../projects/service.js'
import { getMediaLimits, getObjectStorage, StorageError, type ObjectStorage, type StoragePart } from '../storage/index.js'
import { declaredFormat, verifiedSignature } from './signature.js'
import type { InitInput } from './validation.js'

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Session = typeof mediaUploads.$inferSelect
type AssetRow = typeof mediaAssets.$inferSelect
export class MediaError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 413 | 503, public readonly code: string) { super(code) }
}
async function mediaTransaction<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '250ms'`)
      return operation(tx)
    })
  } catch (error) {
    let cause: unknown = error
    while (cause instanceof Error) {
      if ('code' in cause && cause.code === '55P03') throw new MediaError(503, 'MEDIA_BUSY')
      cause = 'cause' in cause ? cause.cause : undefined
    }
    throw error
  }
}
function safeDisplayName(value: string): string {
  const normalized = value.normalize('NFC').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[/\\]/g, '_').trim()
  return normalized || 'Untitled media'
}
function storage(): ObjectStorage {
  const provider = getObjectStorage()
  if (!provider) throw new MediaError(503, 'STORAGE_UNAVAILABLE')
  return provider
}
function serializeAsset(row: AssetRow): Asset {
  return { id: row.id, ownerId: row.ownerId, originalName: row.originalName, displayName: row.displayName, declaredMime: row.declaredMime, verifiedMime: row.verifiedMime, size: row.size, mediaType: row.mediaType, uploadStatus: row.uploadStatus, validationStatus: row.validationStatus, width: row.width, height: row.height, duration: row.duration, codecMetadata: row.codecMetadata, checksum: row.checksum, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), deletedAt: row.deletedAt?.toISOString() ?? null }
}
async function ownedProject(tx: Transaction, ownerId: string, projectId: string, editable = true) {
  const [row] = await tx.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.ownerId, ownerId))).for('update')
  if (!row) throw new MediaError(404, 'PROJECT_NOT_FOUND')
  if (editable && row.deletedAt) throw new MediaError(409, 'PROJECT_DELETED')
  if (editable && row.archivedAt) throw new MediaError(409, 'PROJECT_ARCHIVED')
  return row
}
async function ownedAsset(tx: Transaction, ownerId: string, id: string, includeDeleted = false) {
  const [row] = await tx.select().from(mediaAssets).where(and(eq(mediaAssets.id, id), eq(mediaAssets.ownerId, ownerId))).for('update')
  if (!row || (!includeDeleted && row.deletedAt)) throw new MediaError(404, 'MEDIA_NOT_FOUND')
  return row
}
async function account(tx: Transaction, ownerId: string) {
  await tx.insert(mediaAccounts).values({ ownerId, quotaBytes: getMediaLimits().quotaBytes }).onConflictDoNothing()
  const [row] = await tx.select().from(mediaAccounts).where(eq(mediaAccounts.ownerId, ownerId)).for('update')
  return row
}
async function usage(tx: Transaction, ownerId: string) {
  const [row] = await tx.select().from(mediaAccounts).where(eq(mediaAccounts.ownerId, ownerId))
  return { usedBytes: row?.usedBytes ?? 0, reservedBytes: row?.reservedBytes ?? 0, quotaBytes: row?.quotaBytes ?? getMediaLimits().quotaBytes, activeUploads: row?.activeUploads ?? 0, maxActiveUploads: getMediaLimits().maxActiveUploads }
}
export async function getUsage(ownerId: string) { return mediaTransaction((tx) => usage(tx, ownerId)) }
async function uploadDto(tx: Transaction, row: Session): Promise<Upload & { notice?: string }> {
  const [asset] = await tx.select().from(mediaAssets).where(and(eq(mediaAssets.id, row.assetId), eq(mediaAssets.ownerId, row.ownerId)))
  const parts = await tx.select().from(mediaUploadParts).where(eq(mediaUploadParts.uploadId, row.id)).orderBy(mediaUploadParts.partNumber)
  return { id: row.id, assetId: row.assetId, projectId: row.projectId, mode: row.mode, status: row.status, partSize: row.partSize, partCount: row.partCount, expiresAt: row.expiresAt.toISOString(), parts: parts.filter((part) => part.etag !== null).map((part) => ({ partNumber: part.partNumber, size: part.size, checksum: part.checksum, etag: part.etag! })), asset: serializeAsset(asset), ...(row.accounting === 'used' && row.status !== 'complete' ? { notice: 'QUARANTINED_BYTES_RETAINED' } : {}) }
}
async function event(tx: Transaction, row: Session, eventType: string) {
  await tx.insert(mediaEvents).values({ ownerId: row.ownerId, assetId: row.assetId, uploadId: row.id, eventType })
}
async function settle(tx: Transaction, row: Session, size: number, status: 'complete' | 'aborted' | 'rejected', retainBytes: boolean) {
  if (row.accounting === 'reserved') {
    const current = await account(tx, row.ownerId)
    await tx.update(mediaAccounts).set({ reservedBytes: current.reservedBytes - size, usedBytes: current.usedBytes + (retainBytes ? size : 0), activeUploads: current.activeUploads - 1 }).where(eq(mediaAccounts.ownerId, row.ownerId))
  }
  const [updated] = await tx.update(mediaUploads).set({ status, accounting: row.accounting === 'reserved' ? (retainBytes ? 'used' : 'released') : row.accounting, updatedAt: new Date() }).where(eq(mediaUploads.id, row.id)).returning()
  return updated
}
async function withUpload<T>(ownerId: string, id: string, operation: (tx: Transaction, row: Session, asset: AssetRow) => Promise<T>, allowExpired = false, recoverFinal = false): Promise<T> {
  return mediaTransaction(async (tx) => {
    // Read identity first, then use one lock order across project saves and upload operations.
    const [identity] = await tx.select().from(mediaUploads).where(and(eq(mediaUploads.id, id), eq(mediaUploads.ownerId, ownerId)))
    if (!identity) throw new MediaError(404, 'UPLOAD_NOT_FOUND')
    await ownedProject(tx, ownerId, identity.projectId, !allowExpired)
    const [row] = await tx.select().from(mediaUploads).where(and(eq(mediaUploads.id, id), eq(mediaUploads.ownerId, ownerId))).for('update')
    const asset = await ownedAsset(tx, ownerId, row.assetId)
    if (!allowExpired && row.status !== 'complete' && row.expiresAt.getTime() <= Date.now() && !(recoverFinal && await storage().head(asset.finalKey))) throw new MediaError(409, 'UPLOAD_EXPIRED')
    return operation(tx, row, asset)
  })
}
function active(row: Session) {
  if (row.status !== 'pending' && row.status !== 'uploading') throw new MediaError(409, 'UPLOAD_NOT_ACTIVE')
}
export async function initialize(ownerId: string, projectId: string, key: string, input: InitInput) {
  storage()
  const format = declaredFormat(input.fileName, input.mimeType)
  if (!format) throw new MediaError(400, 'MEDIA_TYPE_UNSUPPORTED')
  const limits = getMediaLimits()
  if (input.size > limits.limits[format.type]) throw new MediaError(413, 'MEDIA_TOO_LARGE')
  const fingerprint = createHash('sha256').update(JSON.stringify([projectId, input.fileName, input.mimeType, input.size, input.checksum])).digest('hex')
  return mediaTransaction(async (tx) => {
    await ownedProject(tx, ownerId, projectId)
    const current = await account(tx, ownerId)
    const [previous] = await tx.select().from(mediaUploads).where(and(eq(mediaUploads.ownerId, ownerId), eq(mediaUploads.idempotencyKey, key)))
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new MediaError(409, 'IDEMPOTENCY_CONFLICT')
      return uploadDto(tx, previous)
    }
    if (current.activeUploads >= limits.maxActiveUploads) throw new MediaError(409, 'TOO_MANY_UPLOADS')
    if (current.usedBytes + current.reservedBytes + input.size > current.quotaBytes) throw new MediaError(409, 'MEDIA_QUOTA_EXCEEDED')
    const assetId = randomUUID(), id = randomUUID()
    const mode = input.size >= limits.multipartThreshold ? 'multipart' : 'single'
    await tx.insert(mediaAssets).values({ id: assetId, ownerId, originalName: input.fileName, displayName: safeDisplayName(input.fileName), declaredMime: input.mimeType, size: input.size, mediaType: format.type, checksum: input.checksum, finalKey: `final/${ownerId}/${assetId}/${randomUUID()}` })
    await tx.insert(projectMedia).values({ projectId, assetId })
    const [row] = await tx.insert(mediaUploads).values({ id, ownerId, assetId, projectId, idempotencyKey: key, fingerprint, mode, stagingKey: `staging/${ownerId}/${id}/${randomUUID()}`, partSize: limits.partSize, partCount: mode === 'single' ? 1 : Math.ceil(input.size / limits.partSize), expiresAt: new Date(Date.now() + limits.sessionExpiresHours * 3600000) }).returning()
    await tx.update(mediaAccounts).set({ reservedBytes: current.reservedBytes + input.size, activeUploads: current.activeUploads + 1 }).where(eq(mediaAccounts.ownerId, ownerId))
    await event(tx, row, 'initialized')
    return uploadDto(tx, row)
  })
}
export async function createMultipart(ownerId: string, id: string) {
  return withUpload(ownerId, id, async (tx, row) => {
    if (row.status === 'complete') return uploadDto(tx, row)
    active(row)
    if (row.mode !== 'multipart') throw new MediaError(409, 'MULTIPART_REQUIRED')
    if (!row.providerUploadId) {
      const providerUploadId = await storage().createMultipart({ key: row.stagingKey })
      const [updated] = await tx.update(mediaUploads).set({ providerUploadId, status: 'uploading', updatedAt: new Date() }).where(eq(mediaUploads.id, id)).returning()
      await tx.update(mediaAssets).set({ uploadStatus: 'uploading', updatedAt: new Date() }).where(eq(mediaAssets.id, row.assetId))
      await event(tx, row, 'multipart_created')
      return uploadDto(tx, updated)
    }
    return uploadDto(tx, row)
  })
}
export async function issueUploadUrl(ownerId: string, id: string, input: { partNumber?: number; checksum: string }) {
  return withUpload(ownerId, id, async (tx, row, asset) => {
    active(row)
    const provider = storage()
    let result
    if (row.mode === 'single') {
      if (input.partNumber !== undefined || input.checksum !== asset.checksum) throw new MediaError(400, 'INVALID_PART')
      result = await provider.signPut({ key: row.stagingKey, size: asset.size, checksum: asset.checksum })
    } else {
      if (!row.providerUploadId || !input.partNumber || input.partNumber > row.partCount) throw new MediaError(400, 'INVALID_PART')
      const size = Math.min(row.partSize, asset.size - (input.partNumber - 1) * row.partSize)
      const [part] = await tx.select().from(mediaUploadParts).where(and(eq(mediaUploadParts.uploadId, id), eq(mediaUploadParts.partNumber, input.partNumber)))
      if (part && part.checksum !== input.checksum) throw new MediaError(409, 'PART_CHECKSUM_CONFLICT')
      if (!part) await tx.insert(mediaUploadParts).values({ uploadId: id, partNumber: input.partNumber, size, checksum: input.checksum })
      result = await provider.signPart({ key: row.stagingKey, uploadId: row.providerUploadId, partNumber: input.partNumber, size, checksum: input.checksum })
    }
    const expiry = new Date(result.expiresAt)
    await tx.update(mediaUploads).set({ status: 'uploading', lastUrlExpiresAt: row.lastUrlExpiresAt && row.lastUrlExpiresAt > expiry ? row.lastUrlExpiresAt : expiry, updatedAt: new Date() }).where(eq(mediaUploads.id, id))
    await tx.update(mediaAssets).set({ uploadStatus: 'uploading', updatedAt: new Date() }).where(eq(mediaAssets.id, row.assetId))
    // URL issuance is recorded transactionally before the browser receives the capability.
    if (!row.lastUrlExpiresAt) await event(tx, row, 'url_issued')
    return result
  })
}
async function reconcile(tx: Transaction, row: Session, asset: AssetRow): Promise<StoragePart[]> {
  if (!row.providerUploadId) return []
  const parts = await storage().listParts({ key: row.stagingKey, uploadId: row.providerUploadId })
  const expected = await tx.select().from(mediaUploadParts).where(eq(mediaUploadParts.uploadId, row.id))
  const expectedByNumber = new Map(expected.map((part) => [part.partNumber, part]))
  for (const part of parts) {
    const saved = expectedByNumber.get(part.partNumber)
    const size = Math.min(row.partSize, asset.size - (part.partNumber - 1) * row.partSize)
    if (!saved || part.partNumber > row.partCount || part.size !== size) throw new MediaError(409, 'UPLOAD_INTEGRITY_FAILED')
    if (saved.etag !== part.etag) await tx.update(mediaUploadParts).set({ etag: part.etag }).where(and(eq(mediaUploadParts.uploadId, row.id), eq(mediaUploadParts.partNumber, part.partNumber)))
  }
  return parts
}
export async function acknowledgePart(ownerId: string, id: string, partNumber: number, etag: string) {
  return withUpload(ownerId, id, async (tx, row, asset) => {
    active(row)
    if (row.mode !== 'multipart' || partNumber > row.partCount) throw new MediaError(400, 'INVALID_PART')
    const parts = await reconcile(tx, row, asset)
    if (!parts.some((part) => part.partNumber === partNumber && part.etag.replace(/"/g, '') === etag.replace(/"/g, ''))) throw new MediaError(409, 'UPLOAD_INCOMPLETE')
    await event(tx, row, 'part_verified')
    return uploadDto(tx, row)
  })
}
export async function getUpload(ownerId: string, id: string) {
  return withUpload(ownerId, id, async (tx, row, asset) => {
    if (row.mode === 'multipart' && row.providerUploadId && (row.status === 'pending' || row.status === 'uploading')) {
      // A successful provider completion can outlive a rolled-back database transaction.
      const staged = await storage().head(row.stagingKey)
      if (!staged) await reconcile(tx, row, asset)
    }
    return uploadDto(tx, row)
  }, true)
}
let completing = 0
const completingOwners = new Map<string, number>()
export async function completeUpload(ownerId: string, id: string) {
  const ownedCompletions = completingOwners.get(ownerId) ?? 0
  if (completing >= 4 || ownedCompletions >= 2) throw new MediaError(503, 'MEDIA_COMPLETION_BUSY')
  completing++
  completingOwners.set(ownerId, ownedCompletions + 1)
  try {
    const result = await withUpload(ownerId, id, async (tx, row, asset) => {
      if (row.status === 'complete') return { asset: serializeAsset(asset) }
      active(row)
      const provider = storage()
      let final = await provider.head(asset.finalKey)
      let verifiedMime: string | null = null
      if (final) {
        if (final.size !== asset.size || final.metadata['upload-id'] !== row.id || final.metadata.checksum !== asset.checksum || final.contentType !== asset.declaredMime) throw new MediaError(409, 'UPLOAD_INTEGRITY_FAILED')
        verifiedMime = final.contentType
      } else {
        let staged = await provider.head(row.stagingKey)
        if (!staged && row.mode === 'multipart') {
          if (!row.providerUploadId) throw new MediaError(409, 'UPLOAD_INCOMPLETE')
          const parts = await reconcile(tx, row, asset)
          if (parts.length !== row.partCount || parts.some((part, index) => part.partNumber !== index + 1)) throw new MediaError(409, 'UPLOAD_INCOMPLETE')
          await provider.completeMultipart({ key: row.stagingKey, uploadId: row.providerUploadId, parts })
          staged = await provider.head(row.stagingKey)
        }
        if (!staged) throw new MediaError(409, 'UPLOAD_INCOMPLETE')
        const hash = createHash('md5'), header = Buffer.alloc(4096)
        let captured = 0
        if (staged.size === asset.size) {
          for await (const chunk of provider.readStream({ key: row.stagingKey, etag: staged.etag, expectedSize: asset.size })) {
            hash.update(chunk)
            if (captured < header.length) { const size = Math.min(chunk.length, header.length - captured); header.set(chunk.subarray(0, size), captured); captured += size }
          }
          verifiedMime = verifiedSignature(header.subarray(0, captured), asset.declaredMime)
        }
        const integrity = staged.size === asset.size && hash.digest('base64') === asset.checksum
        if (!integrity || !verifiedMime) {
          await tx.update(mediaAssets).set({ uploadStatus: 'rejected', validationStatus: 'rejected', updatedAt: new Date() }).where(eq(mediaAssets.id, asset.id))
          await settle(tx, row, asset.size, 'rejected', true)
          await event(tx, row, 'rejected')
          return { error: integrity ? 'MEDIA_SIGNATURE_REJECTED' : 'UPLOAD_INTEGRITY_FAILED' }
        }
        final = await provider.promote({ stagingKey: row.stagingKey, finalKey: asset.finalKey, etag: staged.etag, size: asset.size, mimeType: verifiedMime, metadata: { 'upload-id': row.id, checksum: asset.checksum } })
      }
      const [updated] = await tx.update(mediaAssets).set({ uploadStatus: 'complete', validationStatus: 'pending_validation', verifiedMime, finalEtag: final.etag, updatedAt: new Date() }).where(eq(mediaAssets.id, asset.id)).returning()
      await settle(tx, row, asset.size, 'complete', true)
      await event(tx, row, 'completed')
      return { asset: serializeAsset(updated) }
    }, false, true)
    if ('error' in result) throw new MediaError(409, result.error!)
    return result
  } finally {
    completing--
    const remaining = (completingOwners.get(ownerId) ?? 1) - 1
    if (remaining) completingOwners.set(ownerId, remaining)
    else completingOwners.delete(ownerId)
  }
}
export async function abortUpload(ownerId: string, id: string) {
  return withUpload(ownerId, id, async (tx, row, asset) => {
    if (row.status === 'complete' || row.status === 'aborted' || row.status === 'rejected') return uploadDto(tx, row)
    let retain = row.mode === 'single' && row.lastUrlExpiresAt !== null
    if (row.mode === 'multipart') {
      const provider = storage()
      const uploadId = row.providerUploadId ?? await provider.findMultipart({ key: row.stagingKey })
      if (uploadId) {
        await provider.abortMultipart({ key: row.stagingKey, uploadId })
        try {
          await provider.listParts({ key: row.stagingKey, uploadId })
          retain = true
        } catch (error) {
          if (!(error instanceof StorageError) || error.code !== 'STORAGE_NOT_FOUND') throw error
        }
      }
      retain = retain || (await provider.findMultipart({ key: row.stagingKey })) !== null || (await provider.head(row.stagingKey)) !== null
    }
    const updated = await settle(tx, row, asset.size, 'aborted', retain)
    await tx.update(mediaAssets).set({ uploadStatus: 'aborted', updatedAt: new Date() }).where(eq(mediaAssets.id, asset.id))
    await event(tx, row, 'aborted')
    return uploadDto(tx, updated)
  }, true)
}

export async function getAsset(ownerId: string, id: string) {
  return mediaTransaction(async (tx) => ({ asset: serializeAsset(await ownedAsset(tx, ownerId, id)) }))
}
export async function listMedia(ownerId: string, projectId: string, page: number, pageSize: number) {
  return mediaTransaction(async (tx) => {
    await ownedProject(tx, ownerId, projectId, false)
    const condition = and(eq(projectMedia.projectId, projectId), eq(mediaAssets.ownerId, ownerId), isNull(mediaAssets.deletedAt))
    const [{ total }] = await tx.select({ total: count() }).from(projectMedia).innerJoin(mediaAssets, eq(mediaAssets.id, projectMedia.assetId)).where(condition)
    const rows = await tx.select({ asset: mediaAssets }).from(projectMedia).innerJoin(mediaAssets, eq(mediaAssets.id, projectMedia.assetId)).where(condition).orderBy(desc(mediaAssets.createdAt), desc(mediaAssets.id)).limit(pageSize).offset((page - 1) * pageSize)
    const uploads: Upload[] = []
    for (const { asset } of rows) {
      const [row] = await tx.select().from(mediaUploads).where(and(eq(mediaUploads.assetId, asset.id), eq(mediaUploads.ownerId, ownerId), eq(mediaUploads.projectId, projectId)))
      if (row) uploads.push(await uploadDto(tx, row))
    }
    return { assets: rows.map(({ asset }) => serializeAsset(asset)), uploads, usage: await usage(tx, ownerId), total, page, pageSize, hasMore: page * pageSize < total }
  })
}
export async function assetUrl(ownerId: string, id: string, disposition: 'inline' | 'attachment') {
  return mediaTransaction(async (tx) => {
    const asset = await ownedAsset(tx, ownerId, id)
    if (asset.uploadStatus !== 'complete' || asset.validationStatus !== 'pending_validation' || !asset.verifiedMime) throw new MediaError(409, 'MEDIA_NOT_READY')
    // Inspect every link: a duplicate in an active project keeps playback available.
    const refs = await tx.select({ ownerId: projects.ownerId, archivedAt: projects.archivedAt, deletedAt: projects.deletedAt }).from(projectMedia).innerJoin(projects, eq(projects.id, projectMedia.projectId)).where(eq(projectMedia.assetId, id))
    if (!refs.some((ref) => ref.ownerId === ownerId && !ref.archivedAt && !ref.deletedAt)) throw new MediaError(409, 'MEDIA_NO_ACTIVE_PROJECT')
    return storage().signGet({ key: asset.finalKey, mimeType: asset.verifiedMime, disposition })
  })
}
export async function renameAsset(ownerId: string, id: string, displayName: string) {
  return mediaTransaction(async (tx) => {
    await ownedAsset(tx, ownerId, id)
    const [row] = await tx.update(mediaAssets).set({ displayName: safeDisplayName(displayName), updatedAt: new Date() }).where(eq(mediaAssets.id, id)).returning()
    await tx.insert(mediaEvents).values({ ownerId, assetId: id, eventType: 'renamed' })
    return { asset: serializeAsset(row) }
  })
}
async function projectReferencesAsset(tx: Transaction, projectId: string, assetId: string) {
  // JSON containment handles current and future clip references while retaining legacy drafts.
  const [draft] = await tx.select({ id: projectDrafts.projectId }).from(projectDrafts).where(and(eq(projectDrafts.projectId, projectId), sql`jsonb_path_exists(lower(${projectDrafts.state}::text)::jsonb, '$.** ? (@.sourceassetid == $id || @.assetid == $id)', jsonb_build_object('id', ${assetId.toLowerCase()}::text))`)).limit(1)
  if (draft) return true
  const [revision] = await tx.select({ id: projectRevisions.projectId }).from(projectRevisions).where(and(eq(projectRevisions.projectId, projectId), sql`jsonb_path_exists(lower(${projectRevisions.snapshot}::text)::jsonb, '$.** ? (@.sourceassetid == $id || @.assetid == $id)', jsonb_build_object('id', ${assetId.toLowerCase()}::text))`)).limit(1)
  return !!revision
}
export async function unlinkAsset(ownerId: string, projectId: string, assetId: string) {
  return mediaTransaction(async (tx) => {
    await ownedProject(tx, ownerId, projectId)
    await ownedAsset(tx, ownerId, assetId)
    const [link] = await tx.select().from(projectMedia).where(and(eq(projectMedia.projectId, projectId), eq(projectMedia.assetId, assetId)))
    if (!link) throw new MediaError(404, 'MEDIA_NOT_FOUND')
    if (await projectReferencesAsset(tx, projectId, assetId)) throw new MediaError(409, 'MEDIA_REFERENCED')
    const [upload] = await tx.select().from(mediaUploads).where(eq(mediaUploads.assetId, assetId))
    if (upload && (upload.status === 'pending' || upload.status === 'uploading')) throw new MediaError(409, 'UPLOAD_NOT_ACTIVE')
    await tx.delete(projectMedia).where(and(eq(projectMedia.projectId, projectId), eq(projectMedia.assetId, assetId)))
    await tx.insert(mediaEvents).values({ ownerId, assetId, eventType: 'unlinked' })
    return { removed: true as const }
  })
}
export async function deleteAsset(ownerId: string, id: string) {
  return mediaTransaction(async (tx) => {
    const asset = await ownedAsset(tx, ownerId, id, true)
    if (asset.deletedAt) return { asset: serializeAsset(asset) }
    const [link] = await tx.select().from(projectMedia).where(eq(projectMedia.assetId, id)).limit(1)
    if (link) throw new MediaError(409, 'MEDIA_REFERENCED')
    // Protect every historical JSON reference as well as explicit relation rows.
    const refs = await tx.execute(sql`select 1 from project_drafts where jsonb_path_exists(lower(state::text)::jsonb, '$.** ? (@.sourceassetid == $id || @.assetid == $id)', jsonb_build_object('id', ${id.toLowerCase()}::text)) union all select 1 from project_revisions where jsonb_path_exists(lower(snapshot::text)::jsonb, '$.** ? (@.sourceassetid == $id || @.assetid == $id)', jsonb_build_object('id', ${id.toLowerCase()}::text)) limit 1`)
    if (refs.rows.length) throw new MediaError(409, 'MEDIA_REFERENCED')
    const [upload] = await tx.select().from(mediaUploads).where(eq(mediaUploads.assetId, id))
    if (upload && (upload.status === 'pending' || upload.status === 'uploading')) throw new MediaError(409, 'UPLOAD_NOT_ACTIVE')
    const [row] = await tx.update(mediaAssets).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(mediaAssets.id, id)).returning()
    await tx.insert(mediaEvents).values({ ownerId, assetId: id, eventType: 'deletion_requested' })
    // A tombstone neither removes private objects nor releases their accounted bytes.
    return { asset: serializeAsset(row) }
  })
}
export async function validateProjectSource(tx: Transaction, ownerId: string, projectId: string, state: PersistedProjectState): Promise<void> {
  const wizard = state.wizard as PersistedProjectState['wizard'] & { sourceAssetId?: string | null; sourceState: string }
  if (!wizard.sourceAssetId) {
    if (wizard.sourceState === 'uploaded') throw new ProjectError(409, 'MEDIA_NOT_READY')
    return
  }
  const [asset] = await tx.select({ asset: mediaAssets }).from(mediaAssets).innerJoin(projectMedia, eq(projectMedia.assetId, mediaAssets.id)).where(and(eq(mediaAssets.id, wizard.sourceAssetId), eq(mediaAssets.ownerId, ownerId), eq(projectMedia.projectId, projectId))).for('share', { of: mediaAssets })
  if (!asset || asset.asset.deletedAt || asset.asset.uploadStatus !== 'complete' || asset.asset.validationStatus !== 'pending_validation' || asset.asset.mediaType !== 'video') throw new ProjectError(409, 'MEDIA_NOT_READY')
}
export async function duplicateProjectMedia(tx: Transaction, ownerId: string, sourceId: string, targetId: string): Promise<void> {
  const refs = await tx.select({ asset: mediaAssets }).from(projectMedia).innerJoin(mediaAssets, eq(mediaAssets.id, projectMedia.assetId)).where(eq(projectMedia.projectId, sourceId)).for('share', { of: mediaAssets })
  for (const { asset } of refs) {
    if (asset.ownerId !== ownerId || asset.deletedAt) throw new ProjectError(409, 'MEDIA_NOT_READY')
    await tx.insert(projectMedia).values({ projectId: targetId, assetId: asset.id }).onConflictDoNothing()
  }
}
