import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db, pool } from '../../db/client.js'
import { createTranslation, getTranslation, listTranslationSegments, listTranslationVersions, editTranslationSegment, exportTranslation, retryTranslation, cancelTranslation } from '../../server/translation/service.js'
import { processTranslationRun, recoverTranslationLeases, startTranslationWorker, type TranslationProcessDependencies, type TranslationRuntime } from '../../server/translation/worker.js'
import { executeTranslationBatch } from '../../server/ai/gateway.js'
import { TranslationAdapterError } from '../../server/ai/translation-adapters.js'
import { editSegment } from '../../server/transcription/service.js'
import { translationFixture, removeTranslationFixture, type TranslationFixture as Fixture, type TranslationFixtureOptions } from './fixtures.js'
import { createTranslationQueue, dispatchTranslationOutbox, getTranslationConfig } from '../../server/translation/queue.js'
import { reserveTranscriptionBudget } from '../../server/transcription/accounting.js'

if (process.env.NODE_ENV !== 'test' || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Translation requires isolated _test database')
const owners: string[] = []
beforeAll(async () => { await migrate(db, { migrationsFolder: './migrations' }) })
afterEach(async () => { vi.unstubAllEnvs(); for (const id of owners) await removeTranslationFixture(id); owners.length = 0 })
afterAll(async () => { await pool.end() })
async function fixture(options: TranslationFixtureOptions = {}) {
  const owner = randomUUID(); owners.push(owner)
  await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'not-login-fixture',now())", [owner, `translation-${owner}@example.test`])
  return translationFixture(owner, options)
}
const body = (f: Fixture, sourceLanguage = 'en', targetLanguage = 'my') => ({ transcriptRunId: f.transcriptRunId, sourceVersionId: f.sourceVersionId, sourceLanguage, targetLanguage, consent: true, expectedProviderId: f.providerId })
async function drain(id: string, deps: TranslationProcessDependencies = {}) {
  for (let guard = 0; guard < 30; guard++) {
    const { rows: [run] } = await pool.query('SELECT state,dispatch_generation FROM translation_runs WHERE id=$1', [id])
    if (run.state !== 'queued') return
    await pool.query('UPDATE translation_runs SET available_at=now() WHERE id=$1', [id])
    await processTranslationRun({ runId: id, generation: run.dispatch_generation }, deps)
  }
  throw new Error('Translation did not settle')
}

describe('durable translation with deterministic mock gateway', () => {
  it('pins revision, batches and audit metadata with identical source timings', async () => {
    const f = await fixture({ count: 35 }), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    expect(run).toMatchObject({ state: 'queued', batchCount: 2, sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my', model: 'mock-translation-1', contractVersion: 1, adapterVersion: 1, promptVersion: 1 })
    let calls = 0
    await drain(run.id, { executeBatch: async (input) => { calls++; return executeTranslationBatch(input) } })
    expect(calls).toBe(2)
    expect(await getTranslation(f.ownerId, run.id)).toMatchObject({ state: 'completed', progress: 100, completedBatches: 2 })
    const first = await listTranslationSegments(f.ownerId, run.id, 1, 20), second = await listTranslationSegments(f.ownerId, run.id, 2, 20)
    const segments = [...first.segments, ...second.segments]
    expect(first.hasMore).toBe(true); expect(second.hasMore).toBe(false)
    expect(segments.map(({ sourceSegmentId, ordinal, startUs, endUs, sourceText }) => ({ id: sourceSegmentId, ordinal, startUs, endUs, text: sourceText }))).toEqual(f.segments)
    expect(segments.every((s) => s.text.includes('MOCK_TRANSLATION'))).toBe(true)
    const { rows: requests } = await pool.query("SELECT outcome,request_count FROM ai_request_usage WHERE owner_id=$1 AND purpose='translation'", [f.ownerId])
    expect(requests).toHaveLength(2); expect(requests.every((r) => r.outcome === 'completed' && r.request_count === 1)).toBe(true)
    const { rows: reservations } = await pool.query('SELECT r.state,r.settled_micros FROM translation_budget_reservations r JOIN translation_batch_attempts a ON a.id=r.attempt_id JOIN translation_batches b ON b.id=a.batch_id WHERE b.run_id=$1', [run.id])
    expect(reservations).toHaveLength(2); expect(reservations.every((r) => r.state === 'settled' && BigInt(r.settled_micros) >= 0n)).toBe(true)
  })
  it('replays concurrent job keys and semantic aliases without extra calls, usage or revisions', async () => {
    const f = await fixture(), key = randomUUID()
    const [a, b] = await Promise.all([createTranslation(f.ownerId, f.projectId, key, body(f)), createTranslation(f.ownerId, f.projectId, key, body(f))])
    expect(a.id).toBe(b.id)
    const alias = randomUUID(); expect((await createTranslation(f.ownerId, f.projectId, alias, body(f))).id).toBe(a.id)
    await expect(createTranslation(f.ownerId, f.projectId, alias, body(f, 'en', 'fr'))).rejects.toThrowError('IDEMPOTENCY_CONFLICT')
    let calls = 0
    const deps = { executeBatch: async (input: Parameters<typeof executeTranslationBatch>[0]) => { calls++; return executeTranslationBatch(input) } }
    await Promise.all([processTranslationRun({ runId: a.id, generation: 1 }, deps), processTranslationRun({ runId: a.id, generation: 1 }, deps)])
    await processTranslationRun({ runId: a.id, generation: 1 }, deps)
    expect(calls).toBe(1)
    expect((await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))).id).toBe(a.id)
    expect((await listTranslationVersions(f.ownerId, a.id)).versions).toHaveLength(1)
    expect((await pool.query('SELECT id FROM ai_request_usage WHERE owner_id=$1', [f.ownerId])).rows).toHaveLength(1)
    expect((await pool.query('SELECT r.attempt_id FROM translation_budget_reservations r JOIN translation_batch_attempts a ON a.id=r.attempt_id JOIN translation_batches b ON b.id=a.batch_id WHERE b.run_id=$1', [a.id])).rows).toHaveLength(1)
  })
  it('appends immutable human revisions, fences stale editors and exports selected text', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    await drain(run.id)
    const original = await listTranslationSegments(f.ownerId, run.id), segment = original.segments[1]
    const edited = await editTranslationSegment(f.ownerId, run.id, segment.id, { text: 'လူကိုယ်တိုင် ပြင်ဆင်ထားသည်', expectedVersion: 1 })
    expect(edited.version).toMatchObject({ version: 2, provenance: 'manual', createdBy: f.ownerId })
    expect(edited.segment).toMatchObject({ startUs: segment.startUs, endUs: segment.endUs, sourceSegmentId: segment.sourceSegmentId, text: 'လူကိုယ်တိုင် ပြင်ဆင်ထားသည်' })
    expect((await listTranslationSegments(f.ownerId, run.id, 1, 50, 1)).segments).toEqual(original.segments)
    await expect(editTranslationSegment(f.ownerId, run.id, segment.id, { text: 'stale', expectedVersion: 1 })).rejects.toThrowError('TRANSLATION_SEGMENT_CONFLICT')
    await expect(editTranslationSegment(f.ownerId, run.id, edited.segment.id, { text: 'bad timing', expectedVersion: 2, startUs: 0 })).rejects.toThrowError('INVALID_TRANSLATION_REQUEST')
    expect((await exportTranslation(f.ownerId, run.id, 'srt', 2)).body).toContain('လူကိုယ်တိုင် ပြင်ဆင်ထားသည်')
    expect((await exportTranslation(f.ownerId, run.id, 'srt', 1)).body).not.toContain('လူကိုယ်တိုင် ပြင်ဆင်ထားသည်')
    expect((await exportTranslation(f.ownerId, run.id, 'vtt', 2)).body).toMatch(/^WEBVTT/)
    await expect(pool.query("UPDATE translation_segments SET text='mutated' WHERE id=$1", [segment.id])).rejects.toThrow()
    await expect(pool.query("UPDATE translation_versions SET checksum=$2 WHERE id=$1", [original.versionId, '0'.repeat(64)])).rejects.toThrow()
  })
  it('keeps the pinned source revision after later source edits and supports reverse MY/EN', async () => {
    const f = await fixture({ language: 'my' }), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f, 'my', 'en'))
    await editSegment(f.ownerId, f.transcriptRunId, f.segments[0].id, { text: 'Source revised afterwards', expectedRevision: 1 })
    await drain(run.id)
    const translated = await listTranslationSegments(f.ownerId, run.id)
    expect(translated.segments[0].sourceText).toBe(f.segments[0].text)
    expect(translated.segments[0].text).toContain('MOCK_TRANSLATION')
    expect(await getTranslation(f.ownerId, run.id)).toMatchObject({ sourceLanguage: 'my', targetLanguage: 'en', sourceVersionId: f.sourceVersionId })
  })
  it('retries definitive rejection without repeating committed neighbouring batches', async () => {
    const f = await fixture({ count: 33 }), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    let calls = 0, rejected = false
    await drain(run.id, { executeBatch: async (input) => {
      calls++
      if (input.segments[0].ordinal > 0 && !rejected) { rejected = true; throw new TranslationAdapterError('AI_RATE_LIMITED', true, 429, true) }
      return executeTranslationBatch(input)
    } })
    expect(calls).toBe(3)
    expect((await getTranslation(f.ownerId, run.id)).state).toBe('completed')
    const { rows } = await pool.query('SELECT attempt_count FROM translation_batches WHERE run_id=$1 ORDER BY ordinal', [run.id])
    expect(rows.map((row) => row.attempt_count)).toEqual([1, 2])
  })
  it('stops ambiguous timeouts without blind replay or duplicate accounting', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    let calls = 0
    await drain(run.id, { executeBatch: async () => { calls++; throw new TranslationAdapterError('AI_TIMEOUT', true, null, true) } })
    expect(await getTranslation(f.ownerId, run.id)).toMatchObject({ state: 'outcome_unknown', failure: { code: 'TRANSLATION_OUTCOME_UNKNOWN', retryable: false } })
    await processTranslationRun({ runId: run.id, generation: 1 })
    await expect(retryTranslation(f.ownerId, run.id)).rejects.toThrowError('TRANSLATION_NOT_RETRYABLE')
    expect(calls).toBe(1)
    expect((await pool.query("SELECT outcome FROM ai_request_usage WHERE owner_id=$1", [f.ownerId])).rows).toEqual([{ outcome: 'ambiguous' }])
    const { rows: [reservation] } = await pool.query('SELECT r.state,r.reserved_micros,r.settled_micros FROM translation_budget_reservations r JOIN translation_batch_attempts a ON a.id=r.attempt_id JOIN translation_batches b ON b.id=a.batch_id WHERE b.run_id=$1', [run.id])
    expect(reservation.state).toBe('settled'); expect(reservation.settled_micros).toBe(reservation.reserved_micros)
    expect((await listTranslationVersions(f.ownerId, run.id)).versions).toEqual([])
  })
  it('refuses changed consent, foreign source revisions and unlinked source access', async () => {
    const f = await fixture(), stranger = await fixture()
    await expect(createTranslation(f.ownerId, f.projectId, randomUUID(), { ...body(f), expectedProviderId: randomUUID() })).rejects.toThrowError('TRANSLATION_PROVIDER_CHANGED')
    await expect(createTranslation(f.ownerId, f.projectId, randomUUID(), { ...body(f), sourceVersionId: stranger.sourceVersionId })).rejects.toThrow()
    const run = await createTranslation(stranger.ownerId, stranger.projectId, randomUUID(), body(stranger))
    await expect(getTranslation(f.ownerId, run.id)).rejects.toThrowError('TRANSLATION_NOT_FOUND')
    await pool.query('DELETE FROM project_media WHERE project_id=$1 AND asset_id=$2', [stranger.projectId, stranger.assetId])
    await expect(getTranslation(stranger.ownerId, run.id)).rejects.toThrowError('TRANSLATION_NOT_FOUND')
    let calls = 0
    await drain(run.id, { executeBatch: async (input) => { calls++; return executeTranslationBatch(input) } })
    expect(calls).toBe(0)
  })
  it('cancelled queued work never calls a provider', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    expect((await cancelTranslation(f.ownerId, run.id)).state).toBe('cancelled')
    let calls = 0
    await processTranslationRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { calls++; return executeTranslationBatch(input) } })
    expect(calls).toBe(0)
    expect((await pool.query('SELECT id FROM ai_request_usage WHERE owner_id=$1', [f.ownerId])).rows).toEqual([])
  })
  it('recovers a durable sent lease as unknown and records exactly one conservative charge', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    const hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const work = processTranslationRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { entered.resolve(); await hold.promise; return executeTranslationBatch(input) } })
    await entered.promise
    await pool.query("UPDATE translation_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [run.id])
    await recoverTranslationLeases()
    hold.resolve(); await work
    expect((await getTranslation(f.ownerId, run.id)).state).toBe('outcome_unknown')
    await recoverTranslationLeases()
    expect((await pool.query("SELECT outcome FROM ai_request_usage WHERE owner_id=$1", [f.ownerId])).rows).toEqual([{ outcome: 'ambiguous' }])
    expect((await listTranslationVersions(f.ownerId, run.id)).versions).toEqual([])
  })
  it('counts translation reservations in the existing transcription guard', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    const hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const work = processTranslationRun({ runId: run.id, generation: 1 }, { executeBatch: async (input) => { entered.resolve(); await hold.promise; return executeTranslationBatch(input) } })
    await entered.promise
    const { rows: [r] } = await pool.query("SELECT reserved_micros FROM translation_budget_reservations WHERE owner_id=$1 AND state='reserved'", [f.ownerId])
    vi.stubEnv('AI_GLOBAL_DAILY_BUDGET_MICROS', r.reserved_micros)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await expect(reserveTranscriptionBudget(client, f.ownerId, f.transcriptRunId, null, 1, 1n)).rejects.toThrowError('AI_BUDGET_EXCEEDED')
    } finally { await client.query('ROLLBACK'); client.release(); hold.resolve(); await work }
  })
  it('honors the kill switch before any mock call or reservation', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    vi.stubEnv('AI_KILL_SWITCH', 'true')
    let calls = 0
    await drain(run.id, { executeBatch: async (input) => { calls++; return executeTranslationBatch(input) } })
    expect(calls).toBe(0)
    expect(await getTranslation(f.ownerId, run.id)).toMatchObject({ state: 'failed', failure: { code: 'AI_PROVIDER_DISABLED' } })
    expect((await pool.query('SELECT attempt_id FROM translation_budget_reservations WHERE owner_id=$1', [f.ownerId])).rows).toEqual([])
  })
  it('reconciles lost Redis delivery and executes the durable outbox through BullMQ', async () => {
    const f = await fixture(), run = await createTranslation(f.ownerId, f.projectId, randomUUID(), body(f))
    const config = { ...getTranslationConfig(), prefix: `phase4c-${randomUUID()}-test`, reconcileMs: 100 }, queue = createTranslationQueue(config)
    let runtime: TranslationRuntime | undefined
    try {
      await dispatchTranslationOutbox(queue, config)
      await (await queue.getJob(`${run.id}-1`))!.remove()
      runtime = await startTranslationWorker(config)
      await vi.waitFor(async () => { expect((await getTranslation(f.ownerId, run.id)).state).toBe('completed') }, { timeout: 10000, interval: 50 })
      expect((await pool.query('SELECT id FROM ai_request_usage WHERE owner_id=$1', [f.ownerId])).rows).toHaveLength(1)
    } finally { await runtime?.close(); await queue.obliterate({ force: true }); await queue.close() }
  })
})
