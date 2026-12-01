import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db, pool } from '../../db/client.js'
import { createRecap, getRecap, listRecaps, listRecapLines, listRecapVersions, editRecapLines, exportRecap, retryRecap, cancelRecap } from '../../server/recap/service.js'
import { processRecapRun, recoverRecapLeases, startRecapWorker, type RecapProcessDependencies, type RecapRuntime } from '../../server/recap/worker.js'
import { executeRecapBatch } from '../../server/ai/gateway.js'
import { RecapAdapterError, RECAP_LENGTH_LIMITS } from '../../server/ai/recap-adapters.js'
import { editSegment } from '../../server/transcription/service.js'
import { editTranslationSegment, listTranslationSegments } from '../../server/translation/service.js'
import { createRecapQueue, dispatchRecapOutbox, getRecapConfig } from '../../server/recap/queue.js'
import { reserveTranscriptionBudget } from '../../server/transcription/accounting.js'
import { recapFixture, recapBody, removeRecapFixture, translatedSource } from './fixtures.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Recap requires isolated _test database')
const owners: string[] = []
beforeAll(async () => { await migrate(db, { migrationsFolder: './migrations' }) })
afterEach(async () => { vi.unstubAllEnvs(); for (const id of owners) await removeRecapFixture(id); owners.length = 0 })
afterAll(async () => { await pool.end() })
async function fixture(count = 3) {
  const owner = randomUUID(); owners.push(owner)
  await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [owner, `recap-${owner}@example.test`])
  return recapFixture(owner, count)
}
async function drain(id: string, deps: RecapProcessDependencies = {}) {
  for (let guard = 0; guard < 30; guard++) {
    const { rows: [run] } = await pool.query('SELECT state,dispatch_generation FROM recap_runs WHERE id=$1', [id])
    if (run.state !== 'queued') return
    await pool.query('UPDATE recap_runs SET available_at=now() WHERE id=$1', [id])
    await processRecapRun({ runId: id, generation: run.dispatch_generation }, deps)
  }
  throw new Error('Recap did not settle')
}

describe('durable recap through the deterministic mock gateway', () => {
  it('pins transcript, batches in source order, derives span timing and publishes one audited script', async () => {
    const f = await fixture(35), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    expect(run).toMatchObject({ state: 'queued', batchCount: 2, sourceKind: 'transcript', sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my', style: 'neutral', length: 'standard', contractVersion: 1, adapterVersion: 1, promptVersion: 1 })
    let calls = 0
    await drain(run.id, { executeBatch: async (input) => { calls++; return executeRecapBatch(input) } })
    expect(calls).toBe(2)
    expect(await getRecap(f.ownerId, run.id)).toMatchObject({ state: 'completed', progress: 100, completedBatches: 2 })
    const first = await listRecapLines(f.ownerId, run.id, 1, 2), remaining = await listRecapLines(f.ownerId, run.id, 1, 200)
    expect(first.hasMore).toBe(true); expect(first.lines).toEqual(remaining.lines.slice(0, 2))
    expect(remaining.lines.every((line) => line.text.includes('MOCK_RECAP'))).toBe(true)
    let previous = -1
    for (const line of remaining.lines) {
      expect(line.ordinal).toBeGreaterThan(previous); previous = line.ordinal
      const sources = f.segments.filter((s) => line.sourceSegmentIds.includes(s.id))
      expect(sources.length).toBe(line.sourceSegmentIds.length)
      if (line.grounding === 'source') { expect(line.startUs).toBe(Math.min(...sources.map((s) => s.startUs))); expect(line.endUs).toBe(Math.max(...sources.map((s) => s.endUs))) }
      else { expect(line.sourceSegmentIds).toEqual([]); expect(line.startUs).toBeNull(); expect(line.endUs).toBeNull() }
    }
    expect((await listRecapVersions(f.ownerId, run.id)).versions).toHaveLength(1)
    const usage = await pool.query("SELECT outcome,capability FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])
    expect(usage.rows).toEqual([{ outcome: 'completed', capability: 'recap' }, { outcome: 'completed', capability: 'recap' }])
  })
  it('reuses concurrent keys and semantic aliases without duplicate provider calls or accounting', async () => {
    const f = await fixture(), key = randomUUID(), body = recapBody(f)
    const [a, b] = await Promise.all([createRecap(f.ownerId, f.projectId, key, body), createRecap(f.ownerId, f.projectId, key, body)])
    expect(a.id).toBe(b.id)
    const alias = randomUUID(); expect((await createRecap(f.ownerId, f.projectId, alias, body)).id).toBe(a.id)
    await expect(createRecap(f.ownerId, f.projectId, alias, { ...body, style: 'dramatic' })).rejects.toThrowError('IDEMPOTENCY_CONFLICT')
    let calls = 0
    const deps = { executeBatch: async (input: Parameters<typeof executeRecapBatch>[0]) => { calls++; return executeRecapBatch(input) } }
    await Promise.all([processRecapRun({ runId: a.id, generation: 1 }, deps), processRecapRun({ runId: a.id, generation: 1 }, deps)])
    await processRecapRun({ runId: a.id, generation: 1 }, deps)
    expect(calls).toBe(1)
    expect((await createRecap(f.ownerId, f.projectId, randomUUID(), body)).id).toBe(a.id)
    expect((await pool.query("SELECT id FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toHaveLength(1)
    expect((await listRecapVersions(f.ownerId, a.id)).versions).toHaveLength(1)
  })
  it('copies immutable snapshots for text, insert, reorder and delete with stale-version fencing', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f)); await drain(run.id)
    const original = await listRecapLines(f.ownerId, run.id)
    const changed = await editRecapLines(f.ownerId, run.id, { op: 'text', lineId: original.lines[0]!.id, text: 'Human narration', expectedVersion: 1 })
    expect(changed.version).toMatchObject({ version: 2, provenance: 'manual', createdBy: f.ownerId })
    await expect(editRecapLines(f.ownerId, run.id, { op: 'text', lineId: original.lines[0]!.id, text: 'stale', expectedVersion: 1 })).rejects.toThrowError('RECAP_VERSION_CONFLICT')
    await editRecapLines(f.ownerId, run.id, { op: 'insert', index: 1, text: 'A connective transition', sourceSegmentIds: [], grounding: 'connective', expectedVersion: 2 })
    const inserted = await listRecapLines(f.ownerId, run.id)
    expect(inserted.lines[1]).toMatchObject({ text: 'A connective transition', grounding: 'connective', sourceSegmentIds: [], startUs: null, endUs: null })
    await editRecapLines(f.ownerId, run.id, { op: 'reorder', lineIds: inserted.lines.map((l) => l.id).reverse(), expectedVersion: 3 })
    const reordered = await listRecapLines(f.ownerId, run.id)
    expect(reordered.lines.map((l) => l.text)).toEqual(inserted.lines.map((l) => l.text).reverse())
    await editRecapLines(f.ownerId, run.id, { op: 'delete', lineId: reordered.lines.find((l) => l.text === 'A connective transition')!.id, expectedVersion: 4 })
    expect((await listRecapLines(f.ownerId, run.id)).lines.some((l) => l.text === 'A connective transition')).toBe(false)
    expect((await listRecapLines(f.ownerId, run.id, 1, 50, 1)).lines).toEqual(original.lines)
    const exported = await exportRecap(f.ownerId, run.id, 2)
    expect(exported.body).toContain('Human narration'); expect(exported.body.endsWith('\n')).toBe(true)
    expect((await exportRecap(f.ownerId, run.id, 1)).body).not.toContain('Human narration')
    await expect(pool.query("UPDATE recap_lines SET text='mutated' WHERE version_id=$1", [original.versionId])).rejects.toThrow()
    await expect(pool.query('DELETE FROM recap_lines WHERE version_id=$1', [original.versionId])).rejects.toThrow()
    await expect(pool.query("UPDATE recap_versions SET checksum=$2 WHERE id=$1", [original.versionId, '0'.repeat(64)])).rejects.toThrow()
    await expect(pool.query("UPDATE recap_source_segments SET text='mutated' WHERE run_id=$1", [run.id])).rejects.toThrow()
    await expect(pool.query("UPDATE recap_runs SET style='dramatic' WHERE id=$1", [run.id])).rejects.toThrow()
    await expect(pool.query("INSERT INTO recap_lines(version_id,ordinal,text,source_segment_ids,grounding,provenance) VALUES($1,100,'Injected line','{}','connective','manual')", [original.versionId])).rejects.toThrow()
    await expect(pool.query('INSERT INTO recap_source_segments SELECT run_id,source_segment_id,ordinal+100,batch_ordinal,start_us,end_us,text FROM recap_source_segments WHERE run_id=$1 LIMIT 1', [run.id])).rejects.toThrow()
  })
  it('pins selected transcript text despite later published source edits', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    await editSegment(f.ownerId, f.transcriptRunId, f.segments[0]!.id, { text: 'Later transcript edit', expectedRevision: 1 })
    let observed = ''
    await drain(run.id, { executeBatch: async (input) => { observed = input.segments[0]!.text; return executeRecapBatch(input) } })
    expect(observed).toBe(f.segments[0]!.text)
    expect((await getRecap(f.ownerId, run.id)).sourceVersionId).toBe(f.sourceVersionId)
  })
  it('accepts a completed translation revision, derives its language and keeps translated segment identities', async () => {
    const f = await fixture(), source = await translatedSource(f), segments = await listTranslationSegments(f.ownerId, source.run.id)
    const run = await createRecap(f.ownerId, f.projectId, randomUUID(), { ...recapBody(f), sourceKind: 'translation', sourceRunId: source.run.id, sourceVersionId: source.version.id, targetLanguage: 'en' })
    await editTranslationSegment(f.ownerId, source.run.id, segments.segments[0]!.id, { text: 'Later translation edit', expectedVersion: 1 })
    let observed: { id: string; text: string }[] = []
    await drain(run.id, { executeBatch: async (input) => { observed = input.segments.map(({ id, text }) => ({ id, text })); return executeRecapBatch(input) } })
    expect(observed).toEqual(segments.segments.map(({ id, text }) => ({ id, text })))
    expect(await getRecap(f.ownerId, run.id)).toMatchObject({ state: 'completed', sourceKind: 'translation', sourceLanguage: 'my', targetLanguage: 'en' })
  })
  it.each(['short', 'standard', 'detailed'] as const)('bounds %s output by its recorded preset', async (length) => {
    const f = await fixture(32), run = await createRecap(f.ownerId, f.projectId, randomUUID(), { ...recapBody(f), length, style: 'engaging', targetLanguage: 'fr-ca' }); await drain(run.id)
    const result = await listRecapLines(f.ownerId, run.id, 1, 200)
    expect(result.lines.length).toBeGreaterThan(0); expect(result.lines.length).toBeLessThanOrEqual(RECAP_LENGTH_LIMITS[length].maxLines)
    expect(result.lines.reduce((n, l) => n + l.text.length, 0)).toBeLessThanOrEqual(RECAP_LENGTH_LIMITS[length].maxChars)
    expect(await getRecap(f.ownerId, run.id)).toMatchObject({ length, style: 'engaging', targetLanguage: 'fr-ca' })
  })
  it('releases pre-send failure and permits explicit retry after operator correction', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    await drain(run.id, { executeBatch: async () => { throw new RecapAdapterError('AI_DESTINATION_BLOCKED', false, null, false) } })
    expect(await getRecap(f.ownerId, run.id)).toMatchObject({ state: 'failed', failure: { code: 'AI_DESTINATION_BLOCKED', retryable: true } })
    expect((await pool.query("SELECT id FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toEqual([])
    expect((await pool.query('SELECT state,settled_micros FROM recap_budget_reservations WHERE owner_id=$1', [f.ownerId])).rows).toEqual([{ state: 'released', settled_micros: '0' }])
    await retryRecap(f.ownerId, run.id); await drain(run.id)
    expect((await getRecap(f.ownerId, run.id)).state).toBe('completed')
    expect((await pool.query("SELECT id FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toHaveLength(1)
  })
  it('retries only definitive rejections without repeating completed batches', async () => {
    const f = await fixture(33), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    let calls = 0, rejected = false
    await drain(run.id, { executeBatch: async (input) => { calls++; if (input.segments[0]!.ordinal > 0 && !rejected) { rejected = true; throw new RecapAdapterError('AI_RATE_LIMITED', true, 429, true) }; return executeRecapBatch(input) } })
    expect(calls).toBe(3); expect((await getRecap(f.ownerId, run.id)).state).toBe('completed')
    expect((await pool.query('SELECT attempt_count FROM recap_batches WHERE run_id=$1 ORDER BY ordinal', [run.id])).rows.map((b) => b.attempt_count)).toEqual([1, 2])
  })
  it('does not retry or release a sent request with an unknown outcome', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f)); let calls = 0
    await drain(run.id, { executeBatch: async () => { calls++; throw new RecapAdapterError('AI_TIMEOUT', true, null, true) } })
    expect(await getRecap(f.ownerId, run.id)).toMatchObject({ state: 'outcome_unknown', failure: { code: 'RECAP_OUTCOME_UNKNOWN', retryable: false } })
    await expect(retryRecap(f.ownerId, run.id)).rejects.toThrowError('RECAP_NOT_RETRYABLE')
    await processRecapRun({ runId: run.id, generation: 1 }); expect(calls).toBe(1)
    expect((await pool.query("SELECT outcome FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toEqual([{ outcome: 'ambiguous' }])
    const { rows: [r] } = await pool.query('SELECT reserved_micros,settled_micros,state FROM recap_budget_reservations WHERE owner_id=$1', [f.ownerId])
    expect(r.state).toBe('settled'); expect(r.settled_micros).toBe(r.reserved_micros)
    expect((await listRecapVersions(f.ownerId, run.id)).versions).toEqual([])
  })
  it('recovers expired sent leases as unknown, fencing late results and duplicate charges', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    const hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const work = processRecapRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { entered.resolve(); await hold.promise; return executeRecapBatch(input) } })
    await entered.promise
    try { await pool.query("UPDATE recap_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [run.id]); await recoverRecapLeases() } finally { hold.resolve(); await work }
    await recoverRecapLeases()
    expect((await getRecap(f.ownerId, run.id)).state).toBe('outcome_unknown')
    expect((await pool.query("SELECT outcome FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toEqual([{ outcome: 'ambiguous' }])
    expect((await listRecapVersions(f.ownerId, run.id)).versions).toEqual([])
  })
  it('counts in-flight recap reservations in the existing transcription budget guard', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    const hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const work = processRecapRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { entered.resolve(); await hold.promise; return executeRecapBatch(input) } })
    await entered.promise
    const client = await pool.connect()
    try {
      const { rows: [r] } = await pool.query("SELECT reserved_micros FROM recap_budget_reservations WHERE owner_id=$1 AND state='reserved'", [f.ownerId])
      vi.stubEnv('AI_GLOBAL_DAILY_BUDGET_MICROS', r.reserved_micros)
      await client.query('BEGIN')
      await expect(reserveTranscriptionBudget(client, f.ownerId, f.transcriptRunId, null, 1, 1n)).rejects.toThrowError('AI_BUDGET_EXCEEDED')
    } finally { await client.query('ROLLBACK'); client.release(); hold.resolve(); await work }
  })
  it('refuses foreign/unready sources and changed consent, and loses access when unlinked', async () => {
    const unready = await fixture()
    await pool.query("UPDATE transcription_runs SET state='failed',failure_code='TRANSCRIPTION_INTERNAL_ERROR',failure_retryable=false WHERE id=$1", [unready.transcriptRunId])
    await expect(createRecap(unready.ownerId, unready.projectId, randomUUID(), recapBody(unready))).rejects.toThrowError('RECAP_SOURCE_UNREADY')
    const f = await fixture(), stranger = await fixture()
    await expect(createRecap(f.ownerId, f.projectId, randomUUID(), { ...recapBody(f), sourceVersionId: stranger.sourceVersionId })).rejects.toThrow()
    await expect(createRecap(stranger.ownerId, stranger.projectId, randomUUID(), { ...recapBody(stranger), expectedProviderId: randomUUID() })).rejects.toThrowError('RECAP_PROVIDER_CHANGED')
    const run = await createRecap(stranger.ownerId, stranger.projectId, randomUUID(), recapBody(stranger))
    await expect(getRecap(f.ownerId, run.id)).rejects.toThrowError('RECAP_NOT_FOUND')
    expect((await listRecaps(stranger.ownerId, stranger.projectId)).runs.map((r) => r.id)).toContain(run.id)
    await pool.query('DELETE FROM project_media WHERE project_id=$1', [stranger.projectId])
    await expect(getRecap(stranger.ownerId, run.id)).rejects.toThrowError('RECAP_NOT_FOUND')
    let calls = 0; await drain(run.id, { executeBatch: async (input) => { calls++; return executeRecapBatch(input) } }); expect(calls).toBe(0)
  })
  it('cancels queued work without a provider call and refuses disabled providers before reservation', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    expect((await cancelRecap(f.ownerId, run.id)).state).toBe('cancelled')
    let calls = 0; await processRecapRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { calls++; return executeRecapBatch(input) } }); expect(calls).toBe(0)
    const next = await createRecap(f.ownerId, f.projectId, randomUUID(), { ...recapBody(f), style: 'dramatic' })
    vi.stubEnv('AI_KILL_SWITCH', 'true'); await drain(next.id)
    expect(await getRecap(f.ownerId, next.id)).toMatchObject({ state: 'failed', failure: { code: 'AI_PROVIDER_DISABLED' } })
    expect((await pool.query('SELECT attempt_id FROM recap_budget_reservations WHERE owner_id=$1', [f.ownerId])).rows).toEqual([])
  })
  it('reconciles an actual lost BullMQ delivery from PostgreSQL intent', async () => {
    const f = await fixture(), run = await createRecap(f.ownerId, f.projectId, randomUUID(), recapBody(f))
    const config = { ...getRecapConfig(), prefix: `phase4d-${randomUUID()}-test`, reconcileMs: 100 }, queue = createRecapQueue(config)
    let runtime: RecapRuntime | undefined
    try {
      await dispatchRecapOutbox(queue, config); await (await queue.getJob(`${run.id}-1`))!.remove()
      runtime = await startRecapWorker(config)
      await vi.waitFor(async () => { expect((await getRecap(f.ownerId, run.id)).state).toBe('completed') }, { timeout: 10000, interval: 50 })
      expect((await pool.query("SELECT id FROM ai_request_usage WHERE owner_id=$1 AND purpose='recap'", [f.ownerId])).rows).toHaveLength(1)
    } finally { await runtime?.close(); await queue.obliterate({ force: true }); await queue.close() }
  })
})
