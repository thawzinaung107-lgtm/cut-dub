import { z } from 'zod'

export const RECAP_CONTRACT_VERSION = 1
export const RECAP_ADAPTER_VERSION = 1
export const RECAP_PROMPT_VERSION = 1
/** Canonical lower-case BCP-47-ish codes, independent of the UI locale. */
export const recapLanguageSchema = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/).max(48)
export const recapStyleSchema = z.enum(['neutral', 'engaging', 'dramatic'])
export type RecapStyle = z.infer<typeof recapStyleSchema>
export const recapLengthSchema = z.enum(['short', 'standard', 'detailed'])
export type RecapLength = z.infer<typeof recapLengthSchema>
export const RECAP_RUN_STATES = ['queued', 'generating', 'completed', 'failed', 'cancelled', 'outcome_unknown'] as const
export const recapRunStateSchema = z.enum(RECAP_RUN_STATES)
export type RecapRunState = z.infer<typeof recapRunStateSchema>
export const recapRunActive = (state: string): boolean => state === 'queued' || state === 'generating'
const uuid = z.string().uuid().transform((value) => value.toLowerCase())
export const recapCreateSchema = z.object({
  sourceKind: z.enum(['transcript', 'translation']), sourceRunId: uuid, sourceVersionId: uuid,
  targetLanguage: recapLanguageSchema, style: recapStyleSchema.default('neutral'), length: recapLengthSchema.default('standard'),
  consent: z.literal(true), expectedProviderId: uuid,
}).strict()
export type RecapCreate = z.infer<typeof recapCreateSchema>
export const recapSourceSegmentSchema = z.object({
  id: uuid, ordinal: z.number().int().nonnegative(), startUs: z.number().int().nonnegative().safe(),
  endUs: z.number().int().positive().safe(), text: z.string().max(64000),
}).strict().refine((value) => value.endUs > value.startUs)
export type RecapSourceSegment = z.infer<typeof recapSourceSegmentSchema>
/** Provider authority stops at text and references; timing is derived by the domain. */
export const recapOutputLineSchema = z.object({
  text: z.string().trim().min(1).max(8000), sourceSegmentIds: z.array(uuid).max(32), grounding: z.enum(['source', 'connective']),
}).strict().refine((value) => new Set(value.sourceSegmentIds).size === value.sourceSegmentIds.length && (value.grounding === 'source') === (value.sourceSegmentIds.length > 0))
export type RecapOutputLine = z.infer<typeof recapOutputLineSchema>
const expectedVersion = z.number().int().positive()
export const recapEditSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('text'), expectedVersion, lineId: uuid, text: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ op: z.literal('insert'), expectedVersion, index: z.number().int().nonnegative(), text: z.string().trim().min(1).max(8000), sourceSegmentIds: z.array(uuid).max(100000), grounding: z.enum(['source', 'connective']) }).strict(),
  z.object({ op: z.literal('delete'), expectedVersion, lineId: uuid }).strict(),
  z.object({ op: z.literal('reorder'), expectedVersion, lineIds: z.array(uuid).min(1).max(100000) }).strict(),
]).superRefine((value, ctx) => {
  if (value.op === 'insert' && (new Set(value.sourceSegmentIds).size !== value.sourceSegmentIds.length || (value.grounding === 'source') !== (value.sourceSegmentIds.length > 0))) ctx.addIssue({ code: 'custom', path: ['sourceSegmentIds'], message: 'References must be unique and match grounding' })
  if (value.op === 'reorder' && new Set(value.lineIds).size !== value.lineIds.length) ctx.addIssue({ code: 'custom', path: ['lineIds'], message: 'Line identities must be unique' })
})
export type RecapEdit = z.infer<typeof recapEditSchema>
export interface RecapRun {
  id: string; projectId: string; sourceKind: 'transcript' | 'translation'; sourceRunId: string; sourceVersionId: string;
  sourceLanguage: string; targetLanguage: string; style: RecapStyle; length: RecapLength; state: RecapRunState;
  progress: number; batchCount: number; completedBatches: number; segmentCount: number;
  providerId: string; provider: string; model: string; protocol: string;
  contractVersion: number; adapterVersion: number; promptVersion: number;
  activeVersionId: string | null; failure: { code: string; retryable: boolean } | null;
  createdAt: string; completedAt: string | null;
}
export interface RecapVersion {
  id: string; runId: string; version: number; provenance: 'provider' | 'manual';
  lineCount: number; createdAt: string; createdBy: string | null; checksum: string;
}
export interface RecapLine extends RecapOutputLine {
  id: string; versionId: string; ordinal: number; startUs: number | null; endUs: number | null; provenance: 'provider' | 'manual';
}
export interface RecapLinePage {
  version: number; versionId: string; lines: RecapLine[];
  page: number; pageSize: number; total: number; hasMore: boolean;
}
export interface RecapProviderPreview { providerId: string; provider: string; model: string; protocol: string }
export const RECAP_ERROR_CODES = [
  'INVALID_RECAP_REQUEST', 'RECAP_NOT_FOUND', 'RECAP_SOURCE_UNREADY', 'RECAP_PROVIDER_CHANGED',
  'RECAP_VERSION_CONFLICT', 'RECAP_PROVIDER_LIMIT', 'RECAP_OUTCOME_UNKNOWN', 'RECAP_BUSY',
  'RECAP_NOT_RETRYABLE', 'RECAP_SOURCE_MISSING', 'RECAP_INTERNAL_ERROR', 'IDEMPOTENCY_CONFLICT',
  'AI_ROUTE_UNAVAILABLE', 'AI_PROVIDER_DISABLED', 'AI_MODEL_DISABLED', 'AI_CREDENTIAL_UNAVAILABLE',
  'AI_CREDENTIAL_INVALID', 'AI_CAPABILITY_UNSUPPORTED', 'AI_REQUEST_INVALID', 'AI_RESPONSE_INVALID',
  'AI_TIMEOUT', 'AI_RATE_LIMITED', 'AI_PROVIDER_ERROR', 'AI_DESTINATION_BLOCKED', 'AI_BUDGET_EXCEEDED',
  'AI_PRICING_REQUIRED', 'AI_CANCELLED', 'FORBIDDEN', 'UNAUTHORIZED', 'CSRF_FAILED', 'RATE_LIMITED',
] as const
