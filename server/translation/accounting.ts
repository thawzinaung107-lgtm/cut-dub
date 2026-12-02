import type { PoolClient } from 'pg'
import type { AiUsage } from '../../shared/ai.js'
import { estimateCostMicros } from '../ai/gateway.js'
import { getAiConfig } from '../ai/config.js'
import { translationInputBytes, TRANSLATION_PROMPT_OVERHEAD } from '../ai/translation-adapters.js'
import type { TranslationSourceSegment } from '../../shared/translation.js'
import type { TranslationRunRow } from './service.js'
import { TranslationError } from './schema.js'
export function translationEstimate(run: TranslationRunRow, segments: readonly TranslationSourceSegment[]): bigint {
 const inputTokens = translationInputBytes({ sourceLanguage: run.source_language, targetLanguage: run.target_language, segments }) + TRANSLATION_PROMPT_OVERHEAD
 return estimateCostMicros(run.provider_snapshot, { inputTokens, outputTokens: run.provider_snapshot.maxOutputTokens, cachedTokens: null, audioSeconds: null, imageCount: null, requestCount: 1 })!
}
/** One shared lock orders transcription, translation and recap budget admission and settlement. */
export async function reserveTranslationBudget(client: PoolClient, run: TranslationRunRow, attemptId: string, micros: bigint): Promise<void> {
 await client.query("SELECT pg_advisory_xact_lock(hashtext('capdub-transcription-budget'))")
 const prior = await client.query('SELECT 1 FROM translation_budget_reservations WHERE attempt_id=$1', [attemptId])
 if (prior.rowCount) return
 const config = getAiConfig()
 for (const [ownerId, limit] of [[null, config.globalDailyBudgetMicros], [run.owner_id, config.perUserDailyBudgetMicros]] as const) {
  if (limit === 0n) continue
  const { rows: [row] } = await client.query<{ total: string }>(`SELECT (
   (SELECT coalesce(sum(estimated_cost_micros),0) FROM ai_request_usage WHERE ($1::uuid IS NULL OR owner_id=$1) AND created_at>=now()-interval '24 hours') +
   (SELECT coalesce(sum(reserved_micros),0) FROM transcription_budget_reservations WHERE ($1::uuid IS NULL OR owner_id=$1) AND state='reserved') +
   (SELECT coalesce(sum(reserved_micros),0) FROM translation_budget_reservations WHERE ($1::uuid IS NULL OR owner_id=$1) AND state='reserved') +
   (SELECT coalesce(sum(reserved_micros),0) FROM recap_budget_reservations WHERE ($1::uuid IS NULL OR owner_id=$1) AND state='reserved') +
   (SELECT coalesce(sum(reserved_micros),0) FROM voice_budget_reservations WHERE ($1::uuid IS NULL OR owner_id=$1) AND state='reserved'))::text AS total`, [ownerId])
  if (BigInt(row!.total) + micros > limit) throw new TranslationError(429, 'AI_BUDGET_EXCEEDED')
 }
 await client.query('INSERT INTO translation_budget_reservations(attempt_id,owner_id,reserved_micros) VALUES($1,$2,$3)', [attemptId, run.owner_id, micros.toString()])
}
/** Atomic usage link + settlement, with the attempt row locked by the fenced caller. */
export async function settleTranslationAttempt(client: PoolClient, run: TranslationRunRow, attemptId: string, outcome: 'completed' | 'failed' | 'ambiguous', usage: AiUsage | null, durationMs: number, errorCode: string | null, released: boolean): Promise<void> {
 await client.query("SELECT pg_advisory_xact_lock(hashtext('capdub-transcription-budget'))")
 const { rows: [attempt] } = await client.query<{ usage_id: string | null; correlation_id: string; state: string }>('SELECT usage_id,correlation_id,state FROM translation_batch_attempts WHERE id=$1 FOR UPDATE', [attemptId])
 if (!attempt || attempt.usage_id) return
 const { rows: [reservation] } = await client.query<{ reserved_micros: string }>('SELECT reserved_micros FROM translation_budget_reservations WHERE attempt_id=$1', [attemptId])
 const estimated = reservation ? BigInt(reservation.reserved_micros) : 0n
 const actual = released ? 0n : usage && usage.inputTokens !== null && usage.outputTokens !== null ? estimateCostMicros(run.provider_snapshot, usage)! : estimated
 // Preflight has no provider call and therefore no request usage row.
 if (attempt.state !== 'prepared' && attempt.state !== 'preflight_failed') {
  const reported = usage?.inputTokens !== null && usage?.inputTokens !== undefined && usage?.outputTokens !== null && usage?.outputTokens !== undefined
  const { rows: [row] } = await client.query<{ id: string }>(`INSERT INTO ai_request_usage(owner_id,provider_id,model_id,purpose,capability,outcome,usage_source,input_tokens,output_tokens,cached_tokens,request_count,estimated_cost_micros,cost_basis,duration_ms,correlation_id,attempts,error_code)
   VALUES($1,$2,$3,'translation','translation',$4,$5,$6,$7,$8,1,$9,'configured_pricing',$10,$11,1,$12) RETURNING id`, [run.owner_id, run.provider_id, run.provider_snapshot.model, outcome, reported ? 'provider_reported' : 'estimated', reported ? usage!.inputTokens : null, reported ? usage!.outputTokens : null, reported ? usage!.cachedTokens : null, actual.toString(), Math.max(0, Math.min(2147483647, Math.round(durationMs))), attempt.correlation_id, errorCode])
  await client.query('UPDATE translation_batch_attempts SET usage_id=$2 WHERE id=$1', [attemptId, row!.id])
 }
 await client.query("UPDATE translation_budget_reservations SET state=$2,settled_micros=$3,updated_at=now() WHERE attempt_id=$1 AND state='reserved'", [attemptId, released ? 'released' : 'settled', actual.toString()])
}
