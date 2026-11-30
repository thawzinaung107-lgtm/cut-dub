import { createHash } from 'node:crypto'
import { z } from 'zod'
export { translationCreateSchema, translationEditSchema } from '../../shared/translation.js'
export class TranslationError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 413 | 429 | 503, public readonly code: string) { super(code); this.name = 'TranslationError' }
}
export const uuid = z.string().uuid().transform((value) => value.toLowerCase())
export const translationListQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(20), state: z.enum(['active', 'terminal', 'all']).default('all') }).strict()
export const translationSegmentQuerySchema = z.object({ version: z.coerce.number().int().positive().max(1000000).optional(), page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }).strict()
export const translationExportQuerySchema = z.object({ format: z.enum(['srt', 'vtt']), version: z.coerce.number().int().positive().max(1000000).optional() }).strict()
export function parseTranslation<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new TranslationError(400, 'INVALID_TRANSLATION_REQUEST')
  return result.data
}
export const translationChecksum = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
