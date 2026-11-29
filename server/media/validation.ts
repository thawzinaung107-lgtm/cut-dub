import { z } from 'zod'

export const uuid = z.string().uuid().transform((value) => value.toLowerCase())
export const checksum = z.string().regex(/^[A-Za-z0-9+/]{22}==$/).refine((value) => Buffer.from(value, 'base64').toString('base64') === value)
export const idParams = z.object({ id: uuid }).strict()
export const projectParams = z.object({ projectId: uuid }).strict()
export const unlinkParams = projectParams.extend({ assetId: uuid }).strict()
export const partParams = idParams.extend({ partNumber: z.coerce.number().int().min(1).max(10000) }).strict()
export const emptyBody = z.object({}).strict()
export const initBody = z.object({
  fileName: z.string().trim().min(1).max(255).refine((value) => !/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/.test(value)),
  mimeType: z.string().min(1).max(100), size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), checksum,
}).strict()
export const urlBody = z.object({ partNumber: z.number().int().min(1).max(10000).optional(), checksum }).strict()
export const partBody = z.object({ etag: z.string().min(1).max(200).regex(/^["A-Za-z0-9+/=_-]+$/) }).strict()
export const renameBody = z.object({ displayName: z.string().trim().min(1).max(255).refine((value) => !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) }).strict()
export const playbackBody = z.object({ disposition: z.enum(['inline', 'attachment']) }).strict()
export const listQuery = z.object({ page: z.coerce.number().int().min(1).max(1000000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }).strict()
export type InitInput = z.infer<typeof initBody>
