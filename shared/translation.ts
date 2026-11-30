import { z } from 'zod'

export const TRANSLATION_CONTRACT_VERSION = 1
export const TRANSLATION_ADAPTER_VERSION = 1
export const TRANSLATION_PROMPT_VERSION = 1
/** Canonical lower-case BCP-47-ish codes; the engine does not constrain language pairs. */
export const translationLanguageSchema = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/).max(48)
export const TRANSLATION_RUN_STATES = ['queued', 'translating', 'completed', 'failed', 'cancelled', 'outcome_unknown'] as const
export const translationRunStateSchema = z.enum(TRANSLATION_RUN_STATES)
export type TranslationRunState = z.infer<typeof translationRunStateSchema>
export const translationRunActive = (state: string): boolean => state === 'queued' || state === 'translating'
const uuid = z.string().uuid().transform((value) => value.toLowerCase())
export const translationCreateSchema = z.object({
  transcriptRunId: uuid, sourceVersionId: uuid, sourceLanguage: translationLanguageSchema,
  targetLanguage: translationLanguageSchema, consent: z.literal(true), expectedProviderId: uuid,
}).strict().refine((value) => value.sourceLanguage !== value.targetLanguage, { message: 'Choose a different target language' })
export type TranslationCreate = z.infer<typeof translationCreateSchema>
export const translationEditSchema = z.object({ text: z.string().trim().min(1).max(64000), expectedVersion: z.number().int().positive() }).strict()
export const translationSourceSegmentSchema = z.object({
  id: uuid, ordinal: z.number().int().nonnegative(), startUs: z.number().int().nonnegative().safe(),
  endUs: z.number().int().positive().safe(), text: z.string().max(64000),
}).strict().refine((value) => value.endUs > value.startUs)
export type TranslationSourceSegment = z.infer<typeof translationSourceSegmentSchema>
/** Providers return identity and text only. They have no authority over source timing or order. */
export const translationOutputSegmentSchema = z.object({ id: uuid, text: z.string().min(1).max(64000) }).strict()
export type TranslationOutputSegment = z.infer<typeof translationOutputSegmentSchema>
export interface TranslationRun {
  id: string; projectId: string; transcriptRunId: string; sourceVersionId: string;
  sourceLanguage: string; targetLanguage: string; state: TranslationRunState;
  progress: number; batchCount: number; completedBatches: number; segmentCount: number;
  providerId: string; provider: string; model: string; protocol: string;
  contractVersion: number; adapterVersion: number; promptVersion: number;
  activeVersionId: string | null; failure: { code: string; retryable: boolean } | null;
  createdAt: string; completedAt: string | null;
}
export interface TranslationVersion {
  id: string; runId: string; version: number; provenance: 'provider' | 'manual';
  segmentCount: number; createdAt: string; createdBy: string | null; checksum: string;
}
export interface TranslationSegment {
  id: string; versionId: string; sourceSegmentId: string; ordinal: number;
  startUs: number; endUs: number; sourceText: string; text: string; provenance: 'provider' | 'manual';
}
export interface TranslationSegmentPage {
  version: number; versionId: string; segments: TranslationSegment[];
  page: number; pageSize: number; total: number; hasMore: boolean;
}
export interface TranslationProviderPreview { providerId: string; provider: string; model: string; protocol: string }
export const TRANSLATION_ERROR_CODES = [
  'INVALID_TRANSLATION_REQUEST', 'TRANSLATION_NOT_FOUND', 'TRANSLATION_SOURCE_UNREADY',
  'TRANSLATION_PROVIDER_CHANGED', 'TRANSLATION_SEGMENT_CONFLICT', 'TRANSLATION_PROVIDER_LIMIT',
  'TRANSLATION_OUTCOME_UNKNOWN', 'TRANSLATION_BUSY', 'TRANSLATION_NOT_RETRYABLE',
  'TRANSLATION_SOURCE_MISSING', 'TRANSLATION_INTERNAL_ERROR', 'IDEMPOTENCY_CONFLICT',
  'AI_ROUTE_UNAVAILABLE', 'AI_PROVIDER_DISABLED', 'AI_MODEL_DISABLED', 'AI_CREDENTIAL_UNAVAILABLE',
  'AI_CREDENTIAL_INVALID', 'AI_CAPABILITY_UNSUPPORTED', 'AI_REQUEST_INVALID', 'AI_RESPONSE_INVALID',
  'AI_TIMEOUT', 'AI_RATE_LIMITED', 'AI_PROVIDER_ERROR', 'AI_DESTINATION_BLOCKED',
  'AI_BUDGET_EXCEEDED', 'AI_PRICING_REQUIRED', 'AI_CANCELLED', 'FORBIDDEN', 'UNAUTHORIZED', 'CSRF_FAILED', 'RATE_LIMITED',
] as const
