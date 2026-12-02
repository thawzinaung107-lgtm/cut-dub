import { z } from 'zod'

/** Text, transcription, translation, recap and synthesis use separate versioned adapter contracts. */
export const TEXT_PROTOCOLS = ['openai_chat', 'openai_responses', 'gemini', 'elevenlabs', 'mock'] as const
export const TRANSCRIPTION_PROTOCOLS = ['openai_transcriptions', 'openai_compatible_transcriptions', 'elevenlabs_transcriptions', 'mock_transcriptions'] as const
export const VOICE_PROTOCOLS = ['vibi_tts', 'mock_tts'] as const
export type VoiceProtocol = (typeof VOICE_PROTOCOLS)[number]
export const isVoiceProtocol = (protocol: string): protocol is VoiceProtocol => (VOICE_PROTOCOLS as readonly string[]).includes(protocol)
export const aiProtocolSchema = z.enum([...TEXT_PROTOCOLS, ...TRANSCRIPTION_PROTOCOLS, ...VOICE_PROTOCOLS])
export type AiProtocol = z.infer<typeof aiProtocolSchema>
export type TextProtocol = (typeof TEXT_PROTOCOLS)[number]
export type TranscriptionProtocol = (typeof TRANSCRIPTION_PROTOCOLS)[number]
export const isTranscriptionProtocol = (protocol: AiProtocol): protocol is TranscriptionProtocol => (TRANSCRIPTION_PROTOCOLS as readonly string[]).includes(protocol)
export const IMPLEMENTED_PROTOCOLS: readonly AiProtocol[] = ['openai_chat', 'openai_responses', 'mock', 'vibi_tts', 'mock_tts']
export const aiProtocolImplemented = (protocol: AiProtocol): boolean => IMPLEMENTED_PROTOCOLS.includes(protocol)
export const IMPLEMENTED_TRANSCRIPTION_PROTOCOLS: readonly AiProtocol[] = ['openai_transcriptions', 'openai_compatible_transcriptions', 'elevenlabs_transcriptions', 'mock_transcriptions']
export const aiTranscriptionProtocolImplemented = (protocol: AiProtocol): boolean => IMPLEMENTED_TRANSCRIPTION_PROTOCOLS.includes(protocol)
/** Translation deliberately reuses only these existing text wire protocols. */
export const TRANSLATION_PROTOCOLS = ['openai_chat', 'mock'] as const
export type TranslationProtocol = (typeof TRANSLATION_PROTOCOLS)[number]
export const isTranslationProtocol = (protocol: string): protocol is TranslationProtocol => (TRANSLATION_PROTOCOLS as readonly string[]).includes(protocol)
/** Recap uses its own durable contract over these existing text wire protocols. */
export const RECAP_PROTOCOLS = ['openai_chat', 'mock'] as const
export type RecapProtocol = (typeof RECAP_PROTOCOLS)[number]
export const isRecapProtocol = (protocol: string): protocol is RecapProtocol => (RECAP_PROTOCOLS as readonly string[]).includes(protocol)

/** Capability vocabulary; implemented capabilities may require their dedicated durable route. */
export const aiCapabilitySchema = z.enum(['text_generation', 'structured_json', 'vision', 'speech_to_text', 'text_to_speech', 'translation', 'recap', 'embeddings'])
export type AiCapability = z.infer<typeof aiCapabilitySchema>
export const CAPABILITIES = aiCapabilitySchema.options

/** Executable capabilities; durable media/document operations require their dedicated APIs. */
export const IMPLEMENTED_CAPABILITIES: readonly AiCapability[] = ['text_generation', 'structured_json', 'speech_to_text', 'translation', 'recap', 'text_to_speech']
export const aiCapabilityImplemented = (capability: AiCapability): boolean => IMPLEMENTED_CAPABILITIES.includes(capability)

/** Business purposes a request can be made for. Used for routing keys and audit records. */
export const aiPurposeSchema = z.enum(['transcription', 'vision_analysis', 'recap_script', 'recap', 'translation', 'subtitle_refinement', 'voice_generation', 'voice', 'clip_selection', 'text_generation', 'structured_extraction'])
export type AiPurpose = z.infer<typeof aiPurposeSchema>
export const aiPurposeCapability: Readonly<Record<AiPurpose, AiCapability>> = Object.freeze({
  transcription: 'speech_to_text', vision_analysis: 'vision', recap_script: 'text_generation', recap: 'recap', translation: 'translation',
  subtitle_refinement: 'structured_json', voice_generation: 'text_to_speech', voice: 'text_to_speech', clip_selection: 'structured_json',
  text_generation: 'text_generation', structured_extraction: 'structured_json',
})

export const providerHealthSchema = z.enum(['unknown', 'healthy', 'degraded', 'unhealthy', 'unconfigured'])
export type ProviderHealth = z.infer<typeof providerHealthSchema>

/** Stable sanitized connection-test outcomes. Never carries provider payloads or credentials. */
export const CONNECTION_RESULTS = ['success', 'dns_failure', 'network_failure', 'invalid_credentials', 'unsupported_endpoint', 'invalid_model', 'rate_limited', 'timeout', 'provider_server_error', 'blocked_destination'] as const
export const connectionResultSchema = z.enum(CONNECTION_RESULTS)
export type ConnectionResult = z.infer<typeof connectionResultSchema>

export const AI_ERROR_CODES = [
  'AI_PROVIDER_NOT_FOUND', 'AI_MODEL_NOT_FOUND', 'AI_PROVIDER_DISABLED', 'AI_MODEL_DISABLED',
  'AI_CAPABILITY_NOT_IMPLEMENTED', 'AI_CAPABILITY_UNSUPPORTED', 'AI_ROUTE_UNAVAILABLE', 'AI_CREDENTIAL_UNAVAILABLE',
  'AI_CREDENTIAL_INVALID', 'AI_REQUEST_INVALID', 'AI_RESPONSE_INVALID', 'AI_TIMEOUT', 'AI_CANCELLED',
  'AI_RATE_LIMITED', 'AI_PROVIDER_ERROR', 'AI_DESTINATION_BLOCKED', 'AI_BUDGET_EXCEEDED',
  'AI_AMBIGUOUS_OUTCOME', 'AI_BUSY', 'INVALID_AI_REQUEST', 'FORBIDDEN', 'UNAUTHORIZED', 'CSRF_FAILED', 'RATE_LIMITED',
] as const
export type AiErrorCode = (typeof AI_ERROR_CODES)[number]

export const MAX_PROMPT_CHARACTERS = 200_000
export const MAX_RESPONSE_BYTES = 1_048_576

export const aiMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(MAX_PROMPT_CHARACTERS),
}).strict()
export type AiMessage = z.infer<typeof aiMessageSchema>

export const aiUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cachedTokens: z.number().int().nonnegative().nullable(),
  audioSeconds: z.number().nonnegative().nullable(),
  imageCount: z.number().int().nonnegative().nullable(),
  requestCount: z.number().int().nonnegative(),
}).strict()
export type AiUsage = z.infer<typeof aiUsageSchema>

/** Generation request. `jsonSchema` is only valid for the structured_json capability. */
export const aiGenerateRequestSchema = z.object({
  purpose: aiPurposeSchema,
  messages: z.array(aiMessageSchema).min(1).max(64),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(200_000).optional(),
  jsonSchema: z.record(z.string(), z.unknown()).optional(),
  /** Explicit opt-in to an administrator-approved fallback; never implicit. */
  allowFallback: z.boolean().default(false),
  correlationId: z.string().uuid().optional(),
}).strict().superRefine((value, ctx) => {
  const capability = aiPurposeCapability[value.purpose]
  if (capability === 'structured_json' && !value.jsonSchema) ctx.addIssue({ code: 'custom', path: ['jsonSchema'], message: 'Structured output requires a JSON schema' })
  if (capability !== 'structured_json' && value.jsonSchema) ctx.addIssue({ code: 'custom', path: ['jsonSchema'], message: 'JSON schema is only valid for structured output' })
  const characters = value.messages.reduce((total, message) => total + message.content.length, 0)
  if (characters > MAX_PROMPT_CHARACTERS) ctx.addIssue({ code: 'custom', path: ['messages'], message: 'Prompt exceeds the maximum size' })
})
export type AiGenerateRequest = z.infer<typeof aiGenerateRequestSchema>

export const aiGenerateResultSchema = z.object({
  text: z.string(),
  structured: z.record(z.string(), z.unknown()).nullable(),
  providerId: z.string().uuid(), providerName: z.string(), modelId: z.string(), protocol: aiProtocolSchema,
  usage: aiUsageSchema, estimatedCostUsd: z.string().nullable(), usageSource: z.enum(['provider_reported', 'estimated', 'unavailable']),
  attemptCount: z.number().int().positive(), correlationId: z.string().uuid(), durationMs: z.number().int().nonnegative(),
})
export type AiGenerateResult = z.infer<typeof aiGenerateResultSchema>

/** Admin-facing provider DTO. Credentials only ever appear as a masked hint. */
export const aiProviderDtoSchema = z.object({
  id: z.string().uuid(), name: z.string(), providerType: z.string(), protocol: aiProtocolSchema,
  baseUrl: z.string(), enabled: z.boolean(), credentialMask: z.string().nullable(),
  credentialUpdatedAt: z.string().nullable(), credentialVersion: z.number().int().nonnegative(),
  connectTimeoutMs: z.number().int().positive(), requestTimeoutMs: z.number().int().positive(),
  maxRetries: z.number().int().nonnegative(), health: providerHealthSchema, healthCheckedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(), modelCount: z.number().int().nonnegative(),
})
export type AiProviderDto = z.infer<typeof aiProviderDtoSchema>

export const aiModelDtoSchema = z.object({
  id: z.string().uuid(), providerId: z.string().uuid(), modelId: z.string(), displayName: z.string(),
  capabilities: z.array(aiCapabilitySchema), contextWindow: z.number().int().positive().nullable(),
  maxOutputTokens: z.number().int().positive().nullable(), enabled: z.boolean(),
  inputCostPerMillion: z.string().nullable(), outputCostPerMillion: z.string().nullable(), pricingCurrency: z.string().nullable(),
  pricingUnit: z.enum(['per_million_tokens', 'per_audio_minute', 'per_audio_second', 'per_request', 'per_1000_characters']).nullable(),
  pricePer1000Characters: z.string().nullable().default(null),
  audioCostPerMinute: z.string().nullable(), supportedLanguages: z.array(z.string()).nullable(), supportedAudioFormats: z.array(z.string()).nullable(),
  maxAudioBytes: z.number().int().positive().nullable(), maxAudioSeconds: z.number().int().positive().nullable(),
  timestampGranularity: z.enum(['none', 'segment', 'word', 'character']).nullable(), supportsLanguageDetection: z.boolean(), supportsDiarization: z.boolean(),
  priority: z.number().int(), createdAt: z.string(), updatedAt: z.string(),
})
export type AiModelDto = z.infer<typeof aiModelDtoSchema>

export const aiRouteDtoSchema = z.object({
  id: z.string().uuid(), purpose: aiPurposeSchema, capability: aiCapabilitySchema,
  primaryModelId: z.string().uuid().nullable(), fallbackModelId: z.string().uuid().nullable(),
  fallbackAuthorized: z.boolean(), enabled: z.boolean(), updatedAt: z.string(),
})
export type AiRouteDto = z.infer<typeof aiRouteDtoSchema>

export const aiConnectionTestResultSchema = z.object({
  providerId: z.string().uuid(), result: connectionResultSchema, kind: z.enum(['connectivity', 'inference']),
  latencyMs: z.number().int().nonnegative().nullable(), modelCount: z.number().int().nonnegative().nullable(),
  inferenceVerified: z.boolean(), detail: z.string().nullable(), checkedAt: z.string(),
})
export type AiConnectionTestResult = z.infer<typeof aiConnectionTestResultSchema>

export const aiUsageRecordSchema = z.object({
  id: z.string().uuid(), providerId: z.string().uuid().nullable(), modelId: z.string().nullable(), purpose: aiPurposeSchema,
  outcome: z.enum(['completed', 'failed', 'cancelled', 'ambiguous']), usageSource: z.enum(['provider_reported', 'estimated', 'unavailable']),
  inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable(),
  cachedTokens: z.number().int().nonnegative().nullable(), audioSeconds: z.number().nonnegative().nullable(),
  characters: z.number().int().nonnegative().nullable().optional(),
  imageCount: z.number().int().nonnegative().nullable(), requestCount: z.number().int().positive(),
  estimatedCostUsd: z.string().nullable(), durationMs: z.number().int().nonnegative().nullable(), createdAt: z.string(),
})
export type AiUsageRecordDto = z.infer<typeof aiUsageRecordSchema>

export const aiUsageSummarySchema = z.object({
  window: z.enum(['24h', '7d', '30d']),
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(),
  characters: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.string(), byPurpose: z.array(z.object({ purpose: aiPurposeSchema, requests: z.number().int().nonnegative(), estimatedCostUsd: z.string() })),
})
export type AiUsageSummary = z.infer<typeof aiUsageSummarySchema>

/**
 * Phase 4B transcription contract. Defined and validated now; no speech-to-text call is made.
 * Consumes the Phase 3C version-2 manifest's verified audio artifact and source timeline.
 */
export const transcriptionRequestSchema = z.object({
  contractVersion: z.literal(1),
  manifestRunId: z.string().uuid(),
  sourceAssetId: z.string().uuid(),
  audioArtifactId: z.string().uuid(),
  selectedAudioStreamIndex: z.number().int().nonnegative(),
  sourceStartUs: z.number().int().nonnegative().safe(),
  sourceDurationUs: z.number().int().positive().safe(),
  requestedLanguage: z.string().min(2).max(16).nullable(),
  requiredCapability: z.literal('speech_to_text'),
  timestamps: z.literal('segment'),
  outputSchemaVersion: z.literal(1),
}).strict()
export type TranscriptionRequest = z.infer<typeof transcriptionRequestSchema>

export function maskCredential(secret: string): string {
  if (secret.length <= 8) return '••••'
  return `${secret.slice(0, 3)}••••••${secret.slice(-4)}`
}

/** Decimal-safe USD formatting: strings, never floats, for anything money-shaped. */
export function formatUsd(micros: bigint): string {
  const negative = micros < 0n
  const absolute = negative ? -micros : micros
  const whole = absolute / 1_000_000n
  const fraction = (absolute % 1_000_000n).toString().padStart(6, '0')
  return `${negative ? '-' : ''}${whole}.${fraction}`
}
