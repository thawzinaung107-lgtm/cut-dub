import 'dotenv/config'
import type { AiCapability, AiProtocol } from '../../shared/ai.js'

/**
 * AI gateway configuration. Credential keys are validated separately by `server/ai/credentials.ts`,
 * which fails closed; this module covers request-shaping limits and spending guards.
 */
export interface AiConfig {
  /** Hard ceiling on a single provider HTTP request, independent of per-provider configuration. */
  maxRequestMs: number
  maxResponseBytes: number
  /** Retry policy ceiling; per-provider values are clamped to these. */
  maxRetries: number
  retryBaseMs: number
  retryMaxDelayMs: number
  /** Per-user and global spending guards in micro-USD (1e-6 USD). Zero disables the guard. */
  perUserDailyBudgetMicros: bigint
  globalDailyBudgetMicros: bigint
  /** When true, every request is blocked until an administrator resolves configuration. */
  killSwitch: boolean
  /** Structured-output size ceiling independent of the transport ceiling. */
  maxStructuredFields: number
}

const integer = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name]
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid AI configuration: ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid AI configuration: ${name}`)
  return value
}

const micros = (env: NodeJS.ProcessEnv, name: string, fallback: bigint): bigint => {
  const raw = env[name]
  if (raw === undefined) return fallback
  if (!/^\d{1,18}$/.test(raw)) throw new Error(`Invalid AI configuration: ${name}`)
  return BigInt(raw)
}

export function getAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
  const killSwitch = env.AI_KILL_SWITCH
  if (killSwitch !== undefined && !['true', 'false'].includes(killSwitch)) throw new Error('Invalid AI configuration: AI_KILL_SWITCH')
  return {
    maxRequestMs: integer(env, 'AI_MAX_REQUEST_MS', 120_000, 1_000, 600_000),
    maxResponseBytes: integer(env, 'AI_MAX_RESPONSE_BYTES', 1_048_576, 1_024, 8 * 1_048_576),
    maxRetries: integer(env, 'AI_MAX_RETRIES', 3, 0, 5),
    retryBaseMs: integer(env, 'AI_RETRY_BASE_MS', 500, 50, 10_000),
    retryMaxDelayMs: integer(env, 'AI_RETRY_MAX_DELAY_MS', 8_000, 100, 60_000),
    perUserDailyBudgetMicros: micros(env, 'AI_PER_USER_DAILY_BUDGET_MICROS', 0n),
    globalDailyBudgetMicros: micros(env, 'AI_GLOBAL_DAILY_BUDGET_MICROS', 0n),
    killSwitch: killSwitch === 'true',
    maxStructuredFields: integer(env, 'AI_MAX_STRUCTURED_FIELDS', 512, 1, 4096),
  }
}

/**
 * Per-protocol capability matrix. Text, transcription and synthesis wire protocols are separate
 * families; durable operations execute only through their dedicated domain gateway paths.
 */
export const PROTOCOL_CAPABILITIES: Readonly<Record<AiProtocol, readonly AiCapability[]>> = Object.freeze({
  openai_chat: ['text_generation', 'structured_json', 'translation', 'recap'],
  openai_responses: ['text_generation', 'structured_json'],
  gemini: [],
  elevenlabs: [],
  mock: ['text_generation', 'structured_json', 'translation', 'recap'],
  openai_transcriptions: ['speech_to_text'],
  openai_compatible_transcriptions: ['speech_to_text'],
  elevenlabs_transcriptions: ['speech_to_text'],
  mock_transcriptions: ['speech_to_text'],
  vibi_tts: ['text_to_speech'],
  mock_tts: ['text_to_speech'],
})

export const PROVIDER_BASE_URL_LIMITS = Object.freeze({ minLength: 8, maxLength: 512 })
export const AI_NAME_LIMITS = Object.freeze({ minLength: 1, maxLength: 120 })
export const AI_MODEL_ID_LIMITS = Object.freeze({ minLength: 1, maxLength: 200 })
