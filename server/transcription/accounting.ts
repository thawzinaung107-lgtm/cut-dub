import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { formatUsd } from '../../shared/ai.js'
import { getAiConfig } from '../ai/config.js'

/**
 * Transcription cost controls and usage accounting.
 *
 * Money never touches floating point: prices are `numeric(18,6)` USD and every computed value is an
 * integer micro-USD bigint. A model whose operator has not configured an audio price yields `null`,
 * which the API reports as "pricing not configured" rather than a fabricated zero.
 *
 * Two separate facts are recorded:
 *  - a *reservation*, taken before audio leaves the server, so concurrent runs cannot exceed a budget;
 *  - a *usage row*, written after the provider call, carrying provider-reported audio duration when
 *    the provider supplied one and an explicit `estimated` basis otherwise.
 *
 * A reservation with no recorded outcome is not proof of zero cost, so an `outcome_unknown` attempt
 * settles at its full estimate instead of being silently released.
 */

export interface TranscriptionPricingModel {
  audio_cost_per_minute: string | null
  pricing_currency: string | null
}

/** Integer micro-USD cost of `audioSeconds` at the configured per-minute price, or null. */
export function transcriptionCostMicros(model: TranscriptionPricingModel, audioSeconds: number): bigint | null {
  if (!model.audio_cost_per_minute) return null
  if (!Number.isFinite(audioSeconds) || audioSeconds < 0) return null
  const [whole, fraction = ''] = model.audio_cost_per_minute.split('.')
  // Per-minute price scaled to micro-USD per second, then applied to the measured duration.
  const microsPerMinute = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6))
  const millisOfAudio = BigInt(Math.round(audioSeconds * 1000))
  return (microsPerMinute * millisOfAudio) / 60_000n
}

export class TranscriptionCostError extends Error {
  constructor(public readonly status: 409 | 429 | 503, public readonly code: string) { super(code); this.name = 'TranscriptionCostError' }
}

async function spentMicros(client: PoolClient, ownerId: string | null, sinceHours: number): Promise<bigint> {
  const { rows: [row] } = ownerId
    ? await client.query<{ total: string | null }>("SELECT coalesce(sum(estimated_cost_micros),0)::text AS total FROM ai_request_usage WHERE owner_id=$1 AND created_at >= now()-($2::int*interval '1 hour')", [ownerId, sinceHours])
    : await client.query<{ total: string | null }>("SELECT coalesce(sum(estimated_cost_micros),0)::text AS total FROM ai_request_usage WHERE created_at >= now()-($1::int*interval '1 hour')", [sinceHours])
  return BigInt(row.total ?? '0')
}

/** Reservations still in flight count against the guard: money already committed but not yet spent. */
async function reservedMicros(client: PoolClient, ownerId: string | null): Promise<bigint> {
  const { rows: [row] } = await client.query<{ total: string | null }>(
    `SELECT coalesce(sum(reserved_micros),0)::text AS total FROM (
       SELECT owner_id,reserved_micros FROM transcription_budget_reservations WHERE state='reserved'
       UNION ALL
       SELECT owner_id,reserved_micros FROM translation_budget_reservations WHERE state='reserved'
       UNION ALL
       SELECT owner_id,reserved_micros FROM recap_budget_reservations WHERE state='reserved'
       UNION ALL
       SELECT owner_id,reserved_micros FROM voice_budget_reservations WHERE state='reserved'
     ) reservations WHERE ($1::uuid IS NULL OR owner_id=$1)`, [ownerId])
  return BigInt(row.total ?? '0')
}

/**
 * Concurrency-safe budget admission. The owner row lock serialises admissions for one account, so two
 * simultaneous starts cannot both observe the same remaining budget. Guards at 0 are disabled, which
 * is the Phase 4A convention and keeps this opt-in.
 */
export async function reserveTranscriptionBudget(client: PoolClient, ownerId: string, runId: string, chunkId: string | null, attemptNumber: number, micros: bigint | null): Promise<{ reservedMicros: bigint }> {
  const config = getAiConfig()
  // One lock orders admission and settlement across owners for the global transcription budget.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('capdub-transcription-budget'))")
  const prior = await client.query<{ reserved_micros: string }>('SELECT reserved_micros FROM transcription_budget_reservations WHERE run_id=$1 AND chunk_id IS NOT DISTINCT FROM $2 AND attempt_number=$3', [runId, chunkId, attemptNumber])
  if (prior.rows[0]) return { reservedMicros: BigInt(prior.rows[0].reserved_micros) }
  if (micros === null) {
    if (config.globalDailyBudgetMicros > 0n || config.perUserDailyBudgetMicros > 0n) throw new TranscriptionCostError(409, 'AI_PRICING_REQUIRED')
    // Nothing to reserve when pricing is unknown: the operator sees "not configured" rather than 0.
    await client.query("INSERT INTO transcription_budget_reservations(owner_id,run_id,chunk_id,attempt_number,reserved_micros,state) VALUES($1,$2,$3,$4,0,'reserved') ON CONFLICT DO NOTHING", [ownerId, runId, chunkId, attemptNumber])
    return { reservedMicros: 0n }
  }
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
  if (config.globalDailyBudgetMicros > 0n) {
    const spent = await spentMicros(client, null, 24), reserved = await reservedMicros(client, null)
    if (spent + reserved + micros > config.globalDailyBudgetMicros) throw new TranscriptionCostError(429, 'AI_BUDGET_EXCEEDED')
  }
  if (config.perUserDailyBudgetMicros > 0n) {
    const spent = await spentMicros(client, ownerId, 24), reserved = await reservedMicros(client, ownerId)
    if (spent + reserved + micros > config.perUserDailyBudgetMicros) throw new TranscriptionCostError(429, 'AI_BUDGET_EXCEEDED')
  }
  await client.query("INSERT INTO transcription_budget_reservations(owner_id,run_id,chunk_id,attempt_number,reserved_micros,state) VALUES($1,$2,$3,$4,$5,'reserved') ON CONFLICT(run_id,chunk_id,attempt_number) DO NOTHING", [ownerId, runId, chunkId, attemptNumber, micros.toString()])
  return { reservedMicros: micros }
}
export async function settleTranscriptionBudget(client: PoolClient, runId: string, chunkId: string | null, actualMicros: bigint | null, outcome: 'settled' | 'released' | 'unknown'): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('capdub-transcription-budget'))")
  const state = outcome === 'released' ? 'released' : 'settled'
  await client.query(
    `UPDATE transcription_budget_reservations SET state=$3,settled_micros=CASE WHEN $3='released' THEN 0 ELSE coalesce($4::bigint,reserved_micros) END,updated_at=now()
      WHERE run_id=$1 AND chunk_id IS NOT DISTINCT FROM $2 AND state='reserved'`, [runId, chunkId, state, actualMicros?.toString() ?? null])
}

export interface TranscriptionUsageInput {
  ownerId: string
  runId: string
  chunkId: string | null
  providerId: string | null
  modelId: string | null
  audioSeconds: number
  /** Provider-reported duration when the provider returned one; otherwise the measured chunk length. */
  usageSource: 'provider_reported' | 'estimated' | 'unavailable'
  outcome: 'completed' | 'failed' | 'cancelled' | 'ambiguous'
  costMicros: bigint | null
  durationMs: number
  correlationId: string
  attemptNumber: number
  requestedLanguage: string | null
  detectedLanguage: string | null
  errorCode: string | null
}

/**
 * Record one provider call. Token counters stay NULL: speech-to-text is billed by audio duration, and
 * inventing token counts would corrupt the operator's cost view.
 */
export async function recordTranscriptionUsage(client: PoolClient, input: TranscriptionUsageInput): Promise<string> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('capdub-transcription-budget'))")
  const prior = await client.query<{ usage_id: string }>('SELECT usage_id FROM transcription_ai_requests WHERE run_id=$1 AND chunk_id IS NOT DISTINCT FROM $2 AND attempt_number=$3', [input.runId, input.chunkId, input.attemptNumber])
  if (prior.rows[0]) return prior.rows[0].usage_id
  const { rows: [usage] } = await client.query<{ id: string }>(
    `INSERT INTO ai_request_usage(owner_id,provider_id,model_id,purpose,capability,outcome,usage_source,input_tokens,output_tokens,cached_tokens,audio_seconds,image_count,request_count,estimated_cost_micros,cost_basis,duration_ms,correlation_id,attempts,error_code)
     VALUES($1,$2,$3,'transcription','speech_to_text',$4,$5,NULL,NULL,NULL,$6,NULL,1,$7,$8,$9,$10,1,$11) RETURNING id`,
    [input.ownerId, input.providerId, input.modelId, input.outcome, input.usageSource, input.audioSeconds.toFixed(3), input.costMicros?.toString() ?? null,
      input.costMicros === null ? 'no_pricing' : 'configured_pricing', input.durationMs, input.correlationId, input.errorCode])
  await client.query(
    `INSERT INTO transcription_ai_requests(run_id,chunk_id,usage_id,provider_id,model_id,attempt_number,outcome,requested_language,detected_language,audio_seconds,latency_ms,correlation_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(run_id,chunk_id,attempt_number) DO NOTHING`,
    [input.runId, input.chunkId, usage.id, input.providerId, input.modelId, input.attemptNumber, input.outcome, input.requestedLanguage, input.detectedLanguage, input.audioSeconds.toFixed(3), input.durationMs, input.correlationId])
  return usage.id
}

export interface TranscriptionEstimate {
  runId: string | null
  audioSeconds: number
  providerId: string | null
  providerName: string | null
  modelId: string | null
  pricingConfigured: boolean
  pricingCurrency: string | null
  estimatedCostUsd: string | null
  costBasis: 'configured_pricing' | 'no_pricing'
  /** True when a global/per-user guard would refuse the reservation right now. */
  budgetAvailable: boolean
}

/**
 * Estimate the cost of transcribing one prepared source and identify the external provider that would
 * receive the audio. Nothing is reserved or sent: this answers "what would this cost and who gets it".
 */
export async function estimateTranscription(ownerId: string, durationUs: number): Promise<TranscriptionEstimate> {
  const client = await pool.connect()
  try {
    const { rows: [row] } = await client.query<{ provider_id: string; provider_name: string; model_id: string; audio_cost_per_minute: string | null; pricing_currency: string | null }>(
      `SELECT p.id AS provider_id,p.name AS provider_name,m.model_id,m.audio_cost_per_minute,m.pricing_currency
         FROM ai_capability_routes r
         JOIN ai_models m ON m.id=r.primary_model_id AND m.enabled=true AND m.capabilities @> ARRAY['speech_to_text']::text[]
         JOIN ai_providers p ON p.id=m.provider_id AND p.enabled=true
        WHERE r.purpose='transcription' AND r.enabled=true LIMIT 1`)
    const audioSeconds = durationUs / 1_000_000
    if (!row) return { runId: null, audioSeconds, providerId: null, providerName: null, modelId: null, pricingConfigured: false, pricingCurrency: null, estimatedCostUsd: null, costBasis: 'no_pricing', budgetAvailable: false }
    const micros = transcriptionCostMicros({ audio_cost_per_minute: row.audio_cost_per_minute, pricing_currency: row.pricing_currency }, audioSeconds)
    const config = getAiConfig()
    const spent = config.perUserDailyBudgetMicros > 0n ? await spentMicros(client, ownerId, 24) : 0n
    const budgetAvailable = micros === null || (config.perUserDailyBudgetMicros === 0n || spent + micros <= config.perUserDailyBudgetMicros)
    return {
      runId: null, audioSeconds, providerId: row.provider_id, providerName: row.provider_name, modelId: row.model_id,
      pricingConfigured: micros !== null, pricingCurrency: row.pricing_currency,
      estimatedCostUsd: micros === null ? null : formatUsd(micros), costBasis: micros === null ? 'no_pricing' : 'configured_pricing', budgetAvailable,
    }
  } finally { client.release() }
}

/** Operator-facing usage summary for one owner, by window. Estimates only, never an invoice. */
export async function transcriptionUsageSummary(ownerId: string, hours = 24) {
  const { rows } = await pool.query<{ requests: string; audio_seconds: string | null; cost: string | null }>(
    `SELECT count(*)::text AS requests,coalesce(sum(audio_seconds),0)::text AS audio_seconds,coalesce(sum(estimated_cost_micros),0)::text AS cost
       FROM ai_request_usage WHERE owner_id=$1 AND purpose='transcription' AND created_at>=now()-($2::int*interval '1 hour')`, [ownerId, hours])
  const row = rows[0]
  return { requests: Number(row?.requests ?? 0), audioSeconds: Number(row?.audio_seconds ?? 0), estimatedCostUsd: formatUsd(BigInt(row?.cost ?? '0')) }
}
