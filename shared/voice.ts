import { z } from 'zod'
export const VOICE_CONTRACT_VERSION = 1
export const VOICE_ADAPTER_VERSION = 1
export const VOICE_PREVIEW_TEXT = 'Synthetic voice preview sample.'
export const voiceConfigSchema = z.object({ modelRecordId: z.string().uuid(), voiceId: z.string().trim().min(1).max(200), displayName: z.string().trim().min(1).max(200), language: z.string().min(2).max(40), modelId: z.string().min(1).max(200), languageCode: z.string().min(2).max(40), settings: z.record(z.string(), z.number().min(0).max(1)).default({}), enabled: z.boolean().default(true) }).strict()
export type VoiceConfig = z.infer<typeof voiceConfigSchema> & { id: string; providerId: string }
export const voiceCreateSchema = z.object({ recapRunId: z.string().uuid(), scriptVersionId: z.string().uuid(), voiceConfigId: z.string().uuid(), consent: z.literal(true), expectedProviderId: z.string().uuid() }).strict()
export type VoiceCreate = z.infer<typeof voiceCreateSchema>
export type VoiceState = 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled' | 'outcome_unknown'
export interface VoiceRun { id: string; projectId: string | null; recapRunId: string | null; scriptVersionId: string | null; scriptVersion: number | null; voice: VoiceConfig; state: VoiceState; progress: number; lineCount: number; completedLines: number; activeVersion: number | null; synthetic: boolean; provider: string; model: string; contractVersion: number; adapterVersion: number; failure: { code: string; retryable: boolean } | null; createdAt: string; completedAt: string | null }
export interface VoiceArtifact { id: string; key: string; etag: string; checksum: string; size: number; mime: string; durationUs: number; synthetic: boolean }
export interface VoiceLineInput { lineId: string; ordinal: number; text: string; advisoryStartUs: number | null; advisoryEndUs: number | null }
export interface VoicePlacement extends VoiceLineInput { rawArtifactId: string; normalizedArtifactId: string; durationUs: number; startUs: number; endUs: number; overflowUs: number; synthetic: boolean }
export interface VoiceVersion { id: string; runId: string; version: number; totalDurationUs: number; combinedArtifactId: string; placements: VoicePlacement[]; createdAt: string }
export const VOICE_ERROR_CODES = ['INVALID_VOICE_REQUEST','VOICE_NOT_FOUND','VOICE_SOURCE_UNREADY','VOICE_SOURCE_MISSING','VOICE_BUSY','VOICE_NOT_RETRYABLE','VOICE_PROVIDER_CHANGED','VOICE_PROVIDER_LIMIT','VOICE_OUTCOME_UNKNOWN','VOICE_INTERNAL_ERROR','VOICE_NORMALIZATION_FAILED','VOICE_PROBE_FAILED','VOICE_ASSEMBLY_FAILED','VOICE_STORAGE_FAILED','VOICE_VERSION_CONFLICT','VOICE_CONFIG_INVALID','IDEMPOTENCY_CONFLICT'] as const
