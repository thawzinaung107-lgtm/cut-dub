import { z } from 'zod'

export const mediaTypeSchema = z.enum(['video', 'audio', 'image'])
export const uploadStatusSchema = z.enum(['pending', 'uploading', 'complete', 'aborted', 'rejected'])
export const assetSchema = z.object({
  id: z.string().uuid(), ownerId: z.string().uuid(), originalName: z.string(), displayName: z.string(),
  declaredMime: z.string(), verifiedMime: z.string().nullable(), size: z.number().int().nonnegative(),
  mediaType: mediaTypeSchema, uploadStatus: uploadStatusSchema,
  validationStatus: z.enum(['pending', 'pending_validation', 'rejected']),
  width: z.number().nullable(), height: z.number().nullable(), duration: z.number().nullable(),
  codecMetadata: z.record(z.string(), z.unknown()).nullable(), checksum: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(),
})
export type Asset = z.infer<typeof assetSchema>
export const uploadPartSchema = z.object({ partNumber: z.number().int().positive(), size: z.number().int().positive(), etag: z.string(), checksum: z.string() })
export const uploadSchema = z.object({
  id: z.string().uuid(), assetId: z.string().uuid(), projectId: z.string().uuid(),
  mode: z.enum(['single', 'multipart']), status: uploadStatusSchema,
  partSize: z.number().int().positive(), partCount: z.number().int().positive(), expiresAt: z.string(),
  parts: z.array(uploadPartSchema), asset: assetSchema,
  notice: z.literal('QUARANTINED_BYTES_RETAINED').optional(),
})
export type Upload = z.infer<typeof uploadSchema>
export const usageSchema = z.object({
  usedBytes: z.number().int().nonnegative(), reservedBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().positive(), activeUploads: z.number().int().nonnegative(), maxActiveUploads: z.number().int().positive(),
})
export type Usage = z.infer<typeof usageSchema>
export const mediaConfigSchema = z.object({
  limits: z.object({ video: z.number().int().positive(), image: z.number().int().positive(), audio: z.number().int().positive() }),
  multipartThreshold: z.number().int().positive(), partSize: z.number().int().positive(),
  partConcurrency: z.number().int().positive(), maxActiveUploads: z.number().int().positive(),
  urlExpiresSeconds: z.number().int().positive(), sessionExpiresHours: z.number().int().positive(),
  cancellationPolicy: z.literal('single_put_quarantines_reserved_bytes').optional(),
})
export type MediaConfig = z.infer<typeof mediaConfigSchema>
export const signedMediaUrlSchema = z.object({ url: z.string().url(), expiresAt: z.string(), headers: z.record(z.string(), z.string()).optional() })
export const mediaListSchema = z.object({
  assets: z.array(assetSchema), uploads: z.array(uploadSchema), usage: usageSchema,
  total: z.number().int().nonnegative(), page: z.number().int().positive(), pageSize: z.number().int().positive(), hasMore: z.boolean(),
})
export type MediaList = z.infer<typeof mediaListSchema>
