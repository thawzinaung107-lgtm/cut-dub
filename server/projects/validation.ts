import { z } from 'zod'
import { createProjectSchema, projectTypeSchema, saveDraftSchema, workflowStatusSchema } from '../../shared/projects.js'

export { createProjectSchema, saveDraftSchema }
export const projectParamsSchema = z.object({ id: z.string().uuid() }).strict()
export const revisionParamsSchema = projectParamsSchema.extend({ revision: z.coerce.number().int().positive().max(2147483647) }).strict()
export const idempotencyKeySchema = z.string().uuid()
export const expectedRevisionSchema = z.object({ expectedRevision: z.number().int().positive().max(2147483646) }).strict()
export const metadataSchema = expectedRevisionSchema.extend({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).nullable().optional(),
  status: workflowStatusSchema.optional(),
}).strict().refine((body) => body.title !== undefined || body.description !== undefined || body.status !== undefined)
export const duplicateSchema = expectedRevisionSchema.extend({ title: z.string().trim().min(1).max(160).optional() }).strict()
export const openedSchema = z.object({}).strict()
export const listProjectsSchema = z.object({
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  view: z.enum(['recent', 'all', 'archived', 'trash']).default('recent'),
  search: z.string().trim().max(160).optional(),
  type: projectTypeSchema.optional(),
  status: workflowStatusSchema.optional(),
  sort: z.enum(['updated', 'created', 'title', 'opened']).default('updated'),
  direction: z.enum(['asc', 'desc']).default('desc'),
}).strict()
export type ListProjectsQuery = z.infer<typeof listProjectsSchema>
export type MetadataUpdate = z.infer<typeof metadataSchema>
