import { randomUUID } from 'node:crypto'
import { Worker, type Queue } from 'bullmq'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { executeRecapBatch, resolveRecapProvider } from '../ai/gateway.js'
import { RecapAdapterError, normalizeRecapOutput, type RecapResult } from '../ai/recap-adapters.js'
import type { RecapSourceSegment, RecapOutputLine } from '../../shared/recap.js'
import { reserveRecapBudget, settleRecapAttempt, recapEstimate } from './accounting.js'
import { createRecapQueue, dispatchRecapOutbox, getRecapConfig, recapRedisConnection, RECAP_QUEUE_NAME, type RecapConfig, type RecapQueuePayload } from './queue.js'
import { publishRecapVersion, scheduleRecap, recapBatchSource, recapSourceLive, recapTx, type RecapRunRow } from './service.js'
import { RecapError, recapChecksum } from './schema.js'
interface BatchRow { id: string; run_id: string; ordinal: number; source_checksum: string; state: string; attempt_count: number; output: RecapOutputLine[] | null }
interface Claim { run: RecapRunRow; batch: BatchRow; token: string; source: RecapSourceSegment[]; attemptId: string | null }
export interface RecapProcessDependencies { config?: RecapConfig; signal?: AbortSignal; executeBatch?: typeof executeRecapBatch }
export interface RecapRuntime { reconcile(): Promise<number>; close(): Promise<void>; closed: Promise<void> }
async function claimRecap(payload: RecapQueuePayload, config: RecapConfig): Promise<Claim | null> {
 return recapTx(async (client) => {
  const { rows: [run] } = await client.query<RecapRunRow>("SELECT * FROM recap_runs WHERE id=$1 AND dispatch_generation=$2 AND state='queued' AND available_at<=now() FOR UPDATE", [payload.runId, payload.generation])
  if (!run) return null
  if (!await recapSourceLive(client, run)) {
   await client.query("UPDATE recap_runs SET state='failed',failure_code='RECAP_SOURCE_MISSING',failure_retryable=false,completed_at=now(),updated_at=now() WHERE id=$1", [run.id]); await client.query('DELETE FROM recap_outbox WHERE run_id=$1', [run.id]); return null
  }
  const { rows: [batch] } = await client.query<BatchRow>("SELECT * FROM recap_batches WHERE run_id=$1 AND state='pending' ORDER BY ordinal LIMIT 1 FOR UPDATE", [run.id])
  if (!batch) return null
  const token = randomUUID()
  await client.query("UPDATE recap_runs SET state='generating',lease_token=$2,lease_expires_at=now()+($3::int*interval '1 millisecond'),heartbeat_at=now(),started_at=coalesce(started_at,now()),updated_at=now() WHERE id=$1", [run.id, token, config.leaseMs])
  const source = await recapBatchSource(client, run.id, batch.ordinal)
  return { run, batch, token, source, attemptId: null }
 })
}
async function fenced(client: PoolClient, claim: Claim): Promise<RecapRunRow | null> {
 const { rows: [run] } = await client.query<RecapRunRow>("SELECT * FROM recap_runs WHERE id=$1 AND state='generating' AND lease_token=$2 AND lease_expires_at>now() FOR UPDATE", [claim.run.id, claim.token])
 return run ?? null
}
async function prepareAttempt(claim: Claim): Promise<boolean> {
 return recapTx(async (client) => {
  const run = await fenced(client, claim)
  if (!run) return false
  if (run.cancel_requested_at) throw new RecapError(409, 'AI_CANCELLED')
  if (!await recapSourceLive(client, run)) throw new RecapError(409, 'RECAP_SOURCE_MISSING')
  await resolveRecapProvider(client, run.provider_snapshot)
  // Verify this bounded batch against its pinned checksum; snapshot rows are immutable.
  if (recapChecksum(claim.source) !== claim.batch.source_checksum) throw new RecapError(409, 'RECAP_SOURCE_MISSING')
  if (claim.batch.attempt_count >= 3) throw new RecapError(409, 'RECAP_NOT_RETRYABLE')
  const id = randomUUID()
  await client.query("INSERT INTO recap_batch_attempts(id,batch_id,attempt_number,lease_token,state,correlation_id) VALUES($1,$2,$3,$4,'prepared',$5)", [id, claim.batch.id, claim.batch.attempt_count + 1, claim.token, randomUUID()])
  await reserveRecapBudget(client, run, id, recapEstimate(run, claim.source))
  await client.query("UPDATE recap_batches SET state='prepared',attempt_count=attempt_count+1 WHERE id=$1", [claim.batch.id])
  claim.attemptId = id
  return true
 })
}
async function markSent(claim: Claim): Promise<string | null> {
 return recapTx(async (client) => {
  const run = await fenced(client, claim)
  if (!run) return null
  if (run.cancel_requested_at) throw new RecapError(409, 'AI_CANCELLED')
  if (!await recapSourceLive(client, run)) throw new RecapError(409, 'RECAP_SOURCE_MISSING')
  const { rows: [attempt] } = await client.query<{ correlation_id: string }>("UPDATE recap_batch_attempts SET state='sent',sent_at=now() WHERE id=$1 AND lease_token=$2 AND state='prepared' RETURNING correlation_id", [claim.attemptId, claim.token])
  if (!attempt) return null
  await client.query("UPDATE recap_batches SET state='sent' WHERE id=$1", [claim.batch.id])
  return attempt.correlation_id
 })
}
async function completeBatch(claim: Claim, result: RecapResult, durationMs: number): Promise<void> {
 const merged = normalizeRecapOutput({ lines: result.lines }, claim.source, claim.run.length)
 await recapTx(async (client) => {
  const run = await fenced(client, claim)
  if (!run) return
  await settleRecapAttempt(client, run, claim.attemptId!, 'completed', result.usage, durationMs, null, false)
  await client.query("UPDATE recap_batch_attempts SET state='completed',completed_at=now() WHERE id=$1", [claim.attemptId])
  await client.query("UPDATE recap_batches SET state='completed',output=$2,completed_at=now(),error_code=NULL WHERE id=$1", [claim.batch.id, JSON.stringify(merged)])
  const completed = run.completed_batch_count + 1
  if (run.cancel_requested_at || !await recapSourceLive(client, run)) {
   await client.query("UPDATE recap_runs SET state=$2,completed_batch_count=$3,lease_token=NULL,lease_expires_at=NULL,completed_at=now(),failure_code=$4,failure_retryable=false,updated_at=now() WHERE id=$1", [run.id, run.cancel_requested_at ? 'cancelled' : 'failed', completed, run.cancel_requested_at ? null : 'RECAP_SOURCE_MISSING'])
   await client.query('DELETE FROM recap_outbox WHERE run_id=$1', [run.id]); return
  }
  if (completed === run.batch_count) {
   const { rows: batches } = await client.query<BatchRow>("SELECT * FROM recap_batches WHERE run_id=$1 ORDER BY ordinal", [run.id])
   const lines: (RecapOutputLine & { provenance: 'provider' })[] = []
   for (const batch of batches) {
    if (batch.state !== 'completed' || !batch.output) throw new RecapError(409, 'AI_RESPONSE_INVALID')
    const source = await recapBatchSource(client, run.id, batch.ordinal)
    for (const line of normalizeRecapOutput({ lines: batch.output }, source, run.length)) lines.push({ ...line, provenance: 'provider' })
   }
   await publishRecapVersion(client, run, lines, 1, null)
   await client.query("UPDATE recap_runs SET state='completed',progress=100,completed_batch_count=$2,lease_token=NULL,lease_expires_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1", [run.id, completed])
   await client.query('DELETE FROM recap_outbox WHERE run_id=$1', [run.id])
  } else {
   await client.query("UPDATE recap_runs SET state='queued',completed_batch_count=$2,progress=$3,lease_token=NULL,lease_expires_at=NULL,dispatch_generation=dispatch_generation+1,available_at=now(),updated_at=now() WHERE id=$1", [run.id, completed, Math.floor(completed * 100 / run.batch_count)])
   await scheduleRecap(client, run.id)
  }
  await client.query("INSERT INTO recap_events(run_id,batch_id,event_type) VALUES($1,$2,'batch_completed')", [run.id, claim.batch.id])
 })
}
function errorCode(error: unknown): string { return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'RECAP_INTERNAL_ERROR' }
async function failBatch(claim: Claim, error: unknown, sent: boolean, config: RecapConfig, durationMs: number): Promise<void> {
 const code = errorCode(error)
 const knownPreflight = error instanceof RecapAdapterError ? !error.sent : !sent || (error instanceof Error && error.name === 'AiGatewayError')
 const rejected = error instanceof RecapAdapterError && error.sent && error.status === 429
 const unknown = sent && !knownPreflight && !rejected
 const autoRetry = !unknown && (rejected || error instanceof RecapAdapterError && error.retryable)
 await recapTx(async (client) => {
  const run = await fenced(client, claim)
  if (!run) return
  const cancelled = !!run.cancel_requested_at || code === 'AI_CANCELLED'
  if (claim.attemptId) {
   if (knownPreflight) await client.query("UPDATE recap_batch_attempts SET state='preflight_failed' WHERE id=$1", [claim.attemptId])
   await settleRecapAttempt(client, run, claim.attemptId, unknown ? 'ambiguous' : 'failed', null, durationMs, code, !unknown)
   await client.query('UPDATE recap_batch_attempts SET state=$2,error_code=$3,completed_at=now() WHERE id=$1', [claim.attemptId, unknown ? 'unknown' : rejected ? 'rejected' : 'preflight_failed', code])
  }
  const attemptCount = claim.batch.attempt_count + (claim.attemptId ? 1 : 0)
  const retry = !cancelled && autoRetry && attemptCount < config.maxAttempts
  const retryable = !unknown && !cancelled && attemptCount < config.maxAttempts && code !== 'RECAP_SOURCE_MISSING'
  await client.query('UPDATE recap_batches SET state=$2,error_code=$3 WHERE id=$1', [claim.batch.id, unknown ? 'outcome_unknown' : retry ? 'pending' : 'failed', code])
  const state = unknown ? 'outcome_unknown' : cancelled ? 'cancelled' : retry ? 'queued' : 'failed'
  await client.query(`UPDATE recap_runs SET state=$2,failure_code=$3,failure_retryable=$4,lease_token=NULL,lease_expires_at=NULL,completed_at=CASE WHEN $2='queued' THEN NULL ELSE now() END,dispatch_generation=dispatch_generation+1,available_at=now()+($5::int*interval '1 millisecond'),updated_at=now() WHERE id=$1`, [run.id, state, unknown ? 'RECAP_OUTCOME_UNKNOWN' : cancelled ? null : code, retryable, config.retryBaseMs * 2 ** Math.max(0, attemptCount - 1)])
  if (retry) await scheduleRecap(client, run.id); else await client.query('DELETE FROM recap_outbox WHERE run_id=$1', [run.id])
  await client.query('INSERT INTO recap_events(run_id,batch_id,event_type,detail) VALUES($1,$2,$3,$4)', [run.id, claim.batch.id, state, JSON.stringify({ code })])
 })
}
/** One delivery processes one bounded batch. Every next batch has a new durable generation. */
export async function processRecapRun(payload: RecapQueuePayload, deps: RecapProcessDependencies = {}): Promise<void> {
 const config = deps.config ?? getRecapConfig(), claim = await claimRecap(payload, config)
 if (!claim) return
 const controller = new AbortController(), started = Date.now()
 const stop = () => controller.abort()
 deps.signal?.addEventListener('abort', stop, { once: true })
 if (deps.signal?.aborted) stop()
 let beating: Promise<void> | null = null
 const heartbeat = () => {
  if (beating) return
  beating = pool.query<{ cancel_requested_at: Date | null }>("UPDATE recap_runs SET heartbeat_at=now(),lease_expires_at=now()+($3::int*interval '1 millisecond') WHERE id=$1 AND lease_token=$2 AND state='generating' AND lease_expires_at>now() RETURNING cancel_requested_at", [claim.run.id, claim.token, config.leaseMs]).then(({ rows }) => { if (!rows.length || rows[0]!.cancel_requested_at) controller.abort() }).catch(() => controller.abort()).finally(() => { beating = null })
 }
 const timer = setInterval(heartbeat, config.heartbeatMs); timer.unref()
 let sent = false
 try {
  if (controller.signal.aborted) throw new RecapError(409, 'AI_CANCELLED')
  if (!await prepareAttempt(claim)) return
  const correlationId = await markSent(claim)
  if (!correlationId) return
  sent = true
  const result = await (deps.executeBatch ?? executeRecapBatch)({ provider: claim.run.provider_snapshot, sourceLanguage: claim.run.source_language, targetLanguage: claim.run.target_language, style: claim.run.style, length: claim.run.length, segments: claim.source, correlationId, signal: controller.signal })
  await completeBatch(claim, result, Date.now() - started)
 } catch (error) { await failBatch(claim, error, sent, config, Date.now() - started) }
 finally { clearInterval(timer); deps.signal?.removeEventListener('abort', stop); await beating }
}
/** A sent marker with no observed result is charged at the reservation and never dispatched again. */
export async function recoverRecapLeases(config = getRecapConfig()): Promise<number> {
 return recapTx(async (client) => {
  const { rows } = await client.query<RecapRunRow>("SELECT * FROM recap_runs WHERE state='generating' AND lease_expires_at<now() FOR UPDATE SKIP LOCKED")
  for (const run of rows) {
   const { rows: [batch] } = await client.query<BatchRow>("SELECT * FROM recap_batches WHERE run_id=$1 AND state IN ('prepared','sent') FOR UPDATE", [run.id])
   const { rows: [attempt] } = batch ? await client.query<{ id: string; state: string; sent_at: Date | null }>('SELECT * FROM recap_batch_attempts WHERE batch_id=$1 ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE', [batch.id]) : { rows: [] }
   const unknown = attempt?.state === 'sent'
   if (attempt) {
    await settleRecapAttempt(client, run, attempt.id, unknown ? 'ambiguous' : 'failed', null, attempt.sent_at ? Date.now() - attempt.sent_at.getTime() : 0, unknown ? 'RECAP_OUTCOME_UNKNOWN' : 'RECAP_INTERNAL_ERROR', !unknown)
    await client.query('UPDATE recap_batch_attempts SET state=$2,error_code=$3,completed_at=now() WHERE id=$1', [attempt.id, unknown ? 'unknown' : 'preflight_failed', unknown ? 'RECAP_OUTCOME_UNKNOWN' : 'RECAP_INTERNAL_ERROR'])
   }
   const retry = !unknown && !run.cancel_requested_at && (!batch || batch.attempt_count < config.maxAttempts)
   if (batch) await client.query('UPDATE recap_batches SET state=$2,error_code=$3 WHERE id=$1', [batch.id, unknown ? 'outcome_unknown' : retry ? 'pending' : 'failed', unknown ? 'RECAP_OUTCOME_UNKNOWN' : 'RECAP_INTERNAL_ERROR'])
   const state = unknown ? 'outcome_unknown' : run.cancel_requested_at ? 'cancelled' : retry ? 'queued' : 'failed'
   await client.query("UPDATE recap_runs SET state=$2,lease_token=NULL,lease_expires_at=NULL,dispatch_generation=dispatch_generation+1,available_at=now(),completed_at=CASE WHEN $2='queued' THEN NULL ELSE now() END,failure_code=$3,failure_retryable=$4,updated_at=now() WHERE id=$1", [run.id, state, unknown ? 'RECAP_OUTCOME_UNKNOWN' : state === 'cancelled' || retry ? null : 'RECAP_INTERNAL_ERROR', retry])
   if (retry) await scheduleRecap(client, run.id); else await client.query('DELETE FROM recap_outbox WHERE run_id=$1', [run.id])
   await client.query("INSERT INTO recap_events(run_id,event_type) VALUES($1,'stalled')", [run.id])
  }
  return rows.length
 })
}
export async function startRecapWorker(config = getRecapConfig()): Promise<RecapRuntime> {
 const queue = createRecapQueue(config); await queue.setGlobalConcurrency(config.concurrency)
 const shutdown = new AbortController()
 const worker = new Worker<RecapQueuePayload>(RECAP_QUEUE_NAME, (job) => processRecapRun(job.data, { config, signal: shutdown.signal }), { connection: recapRedisConnection(config), prefix: config.prefix, concurrency: config.concurrency, lockDuration: config.leaseMs, stalledInterval: config.leaseMs, maxStalledCount: 1 })
 worker.on('error', () => {}); await worker.waitUntilReady()
 let closing = false, reconciling: Promise<number> | undefined
 const closed = Promise.withResolvers<void>()
 const reconcile = async () => { if (closing) return 0; if (reconciling) return reconciling; reconciling = dispatchRecapOutbox(queue, config).finally(() => { reconciling = undefined }); return reconciling }
 await reconcile()
 const timer = setInterval(() => { void reconcile().catch(() => undefined) }, config.reconcileMs); timer.unref()
 const close = async () => { if (closing) return closed.promise; closing = true; clearInterval(timer); shutdown.abort(); await worker.close(); await reconciling?.catch(() => undefined); await queue.close(); closed.resolve() }
 return { reconcile, close, closed: closed.promise }
}
export async function reconcileRecaps(queue?: Queue<RecapQueuePayload>, config = getRecapConfig()) { const owned = queue ?? createRecapQueue(config); try { return await dispatchRecapOutbox(owned, config) } finally { if (!queue) await owned.close() } }
