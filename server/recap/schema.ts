import { createHash } from 'node:crypto'
import { z } from 'zod'
export { recapCreateSchema, recapEditSchema } from '../../shared/recap.js'
export class RecapError extends Error {
 constructor(public readonly status: 400 | 404 | 409 | 413 | 429 | 503, public readonly code: string) { super(code); this.name = 'RecapError' }
}
export const uuid = z.string().uuid().transform((v) => v.toLowerCase())
export const recapListQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(20), state: z.enum(['active', 'terminal', 'all']).default('all'), sourceKind: z.enum(['transcript', 'translation']).optional(), sourceRunId: uuid.optional() }).strict()
export const recapLineQuerySchema = z.object({ version: z.coerce.number().int().positive().max(1000000).optional(), page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }).strict()
export const recapExportQuerySchema = z.object({ version: z.coerce.number().int().positive().max(1000000).optional() }).strict()
export function parseRecap<T>(schema: z.ZodType<T>, input: unknown): T { const parsed = schema.safeParse(input); if (!parsed.success) throw new RecapError(400, 'INVALID_RECAP_REQUEST'); return parsed.data }
export const recapChecksum = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
