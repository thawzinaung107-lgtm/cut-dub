import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { TRANSLATION_CONTRACT_VERSION, TRANSLATION_ADAPTER_VERSION, TRANSLATION_PROMPT_VERSION, translationCreateSchema, translationEditSchema, type TranslationRun, type TranslationVersion, type TranslationSegment, type TranslationSourceSegment } from '../../shared/translation.js'
import { resolveTranslationProvider, type TranslationProviderSnapshot } from '../ai/gateway.js'
import { exportTranslatedRevision } from './export.js'
import { planTranslationBatches } from './batching.js'
import { TranslationError, parseTranslation, translationChecksum, uuid } from './schema.js'
export { TranslationError, translationCreateSchema, translationEditSchema }
export { translationListQuerySchema, translationSegmentQuerySchema, translationExportQuerySchema } from './schema.js'
export interface TranslationRunRow {
 id: string; owner_id: string; project_id: string; source_asset_id: string; transcript_run_id: string; source_version_id: string;
 source_language: string; target_language: string; provider_id: string; provider_snapshot: TranslationProviderSnapshot; execution_key: string;
 source_checksum: string; contract_version: number; adapter_version: number; prompt_version: number; state: TranslationRun['state'];
 progress: number; batch_count: number; completed_batch_count: number; segment_count: number; active_version_id: string | null;
 dispatch_generation: number; available_at: Date; lease_token: string | null; lease_expires_at: Date | null; cancel_requested_at: Date | null;
 failure_code: string | null; failure_retryable: boolean; created_at: Date; completed_at: Date | null
}
export interface TranslationVersionRow { id: string; run_id: string; version: number; provenance: 'provider' | 'manual'; segment_count: number; checksum: string; created_by: string | null; created_at: Date; sealed: boolean }
export interface TranslationSegmentRow { id: string; version_id: string; source_segment_id: string; ordinal: number; start_us: string; end_us: string; source_text: string; text: string; provenance: 'provider' | 'manual' }
export async function translationTx<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
 const client = await pool.connect()
 try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='1000ms'"); const result = await operation(client); await client.query('COMMIT'); return result }
 catch (error) { await client.query('ROLLBACK'); const code = error instanceof Error && 'code' in error ? error.code : undefined; if (code === '55P03' || code === '40P01' || code === '23505') throw new TranslationError(409, 'TRANSLATION_BUSY'); throw error }
 finally { client.release() }
}
/** Every read and execution rechecks live ownership and the project's source association. */
export async function translationSourceLive(client: PoolClient, run: Pick<TranslationRunRow, 'owner_id' | 'project_id' | 'source_asset_id' | 'transcript_run_id' | 'source_version_id'>): Promise<boolean> {
 const result = await client.query(`SELECT 1 FROM transcription_runs t JOIN transcript_versions v ON v.run_id=t.id
 JOIN projects p ON p.id=t.project_id AND p.owner_id=t.owner_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
 JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=t.source_asset_id
 JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=t.owner_id AND a.deleted_at IS NULL
 WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4 AND t.source_asset_id=$5
 AND t.state IN ('completed','completed_with_warnings') AND v.state='published'`, [run.transcript_run_id, run.source_version_id, run.owner_id, run.project_id, run.source_asset_id])
 return !!result.rowCount
}
export async function ownedTranslation(client: PoolClient, ownerId: string, id: string, lock = false): Promise<TranslationRunRow> {
 const { rows: [run] } = await client.query<TranslationRunRow>(`SELECT * FROM translation_runs WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, ownerId])
 if (!run || !await translationSourceLive(client, run)) throw new TranslationError(404, 'TRANSLATION_NOT_FOUND')
 return run
}
export function translationRunDto(row: TranslationRunRow): TranslationRun {
 return { id: row.id, projectId: row.project_id, transcriptRunId: row.transcript_run_id, sourceVersionId: row.source_version_id, sourceLanguage: row.source_language, targetLanguage: row.target_language, state: row.state, progress: row.progress, batchCount: row.batch_count, completedBatches: row.completed_batch_count, segmentCount: row.segment_count, providerId: row.provider_id, provider: row.provider_snapshot.provider, model: row.provider_snapshot.model, protocol: row.provider_snapshot.protocol, contractVersion: row.contract_version, adapterVersion: row.adapter_version, promptVersion: row.prompt_version, activeVersionId: row.active_version_id, failure: row.failure_code ? { code: row.failure_code, retryable: row.failure_retryable } : null, createdAt: row.created_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null }
}
export function translationVersionDto(row: TranslationVersionRow): TranslationVersion { return { id: row.id, runId: row.run_id, version: row.version, provenance: row.provenance, segmentCount: row.segment_count, checksum: row.checksum, createdBy: row.created_by, createdAt: row.created_at.toISOString() } }
export function translationSegmentDto(row: TranslationSegmentRow): TranslationSegment { return { id: row.id, versionId: row.version_id, sourceSegmentId: row.source_segment_id, ordinal: row.ordinal, startUs: Number(row.start_us), endUs: Number(row.end_us), sourceText: row.source_text, text: row.text, provenance: row.provenance } }
export async function translationProviderPreview(ownerId: string, projectId: string) {
 return translationTx(async (client) => {
  const owned = await client.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL', [projectId, ownerId])
  if (!owned.rowCount) throw new TranslationError(404, 'TRANSLATION_NOT_FOUND')
  const p = await resolveTranslationProvider(client)
  return { providerId: p.providerId, provider: p.provider, model: p.model, protocol: p.protocol }
 })
}
export async function createTranslation(ownerId: string, projectId: string, key: string, input: unknown) {
 const body = parseTranslation(translationCreateSchema, input); key = parseTranslation(uuid, key)
 const requestHash = translationChecksum({ projectId, ...body })
 return translationTx(async (client) => {
  // Serialize admission and alias insertion even when distinct keys describe identical work.
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
  const prior = await client.query<{ request_hash: string; run_id: string }>('SELECT request_hash,run_id FROM translation_idempotency_keys WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, key])
  if (prior.rows[0]) {
   if (prior.rows[0].request_hash !== requestHash) throw new TranslationError(409, 'IDEMPOTENCY_CONFLICT')
   return translationRunDto(await ownedTranslation(client, ownerId, prior.rows[0].run_id))
  }
  const { rows: [transcript] } = await client.query<{ source_asset_id: string; segment_count: number }>(`SELECT t.source_asset_id,v.segment_count FROM transcription_runs t JOIN transcript_versions v ON v.run_id=t.id WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4`, [body.transcriptRunId, body.sourceVersionId, ownerId, projectId])
  if (!transcript) throw new TranslationError(404, 'TRANSLATION_NOT_FOUND')
  const sourceIdentity = { owner_id: ownerId, project_id: projectId, source_asset_id: transcript.source_asset_id, transcript_run_id: body.transcriptRunId, source_version_id: body.sourceVersionId }
  if (!await translationSourceLive(client, sourceIdentity)) throw new TranslationError(409, 'TRANSLATION_SOURCE_UNREADY')
  const provider = await resolveTranslationProvider(client)
  if (provider.providerId !== body.expectedProviderId) throw new TranslationError(409, 'TRANSLATION_PROVIDER_CHANGED')
  const { rows } = await client.query<{ id: string; ordinal: number; start_us: string; end_us: string; text: string }>('SELECT id,ordinal,start_us,end_us,text FROM transcript_segments WHERE version_id=$1 ORDER BY ordinal,id', [body.sourceVersionId])
  const source = rows.map((s) => ({ id: s.id, ordinal: s.ordinal, startUs: Number(s.start_us), endUs: Number(s.end_us), text: s.text }))
  if (source.length !== transcript.segment_count) throw new TranslationError(409, 'TRANSLATION_SOURCE_UNREADY')
  const batches = planTranslationBatches(source, provider), checksum = translationChecksum(source)
  const executionKey = translationChecksum({ ...sourceIdentity, checksum, sourceLanguage: body.sourceLanguage, targetLanguage: body.targetLanguage, provider })
  const replay = await client.query<TranslationRunRow>('SELECT * FROM translation_runs WHERE owner_id=$1 AND execution_key=$2', [ownerId, executionKey])
  let run = replay.rows[0]
  if (!run) {
   const active = await client.query("SELECT 1 FROM translation_runs WHERE owner_id=$1 AND state IN ('queued','translating')", [ownerId])
   if (active.rowCount) throw new TranslationError(409, 'TRANSLATION_BUSY')
   const inserted = await client.query<TranslationRunRow>(`INSERT INTO translation_runs(owner_id,project_id,source_asset_id,transcript_run_id,source_version_id,source_language,target_language,provider_id,provider_snapshot,execution_key,source_checksum,contract_version,adapter_version,prompt_version,batch_count,segment_count)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, [ownerId, projectId, transcript.source_asset_id, body.transcriptRunId, body.sourceVersionId, body.sourceLanguage, body.targetLanguage, provider.providerId, JSON.stringify(provider), executionKey, checksum, TRANSLATION_CONTRACT_VERSION, TRANSLATION_ADAPTER_VERSION, TRANSLATION_PROMPT_VERSION, batches.length, source.length])
   run = inserted.rows[0]!
   for (const [ordinal, segments] of batches.entries()) {
    await client.query('INSERT INTO translation_batches(run_id,ordinal,source_checksum) VALUES($1,$2,$3)', [run.id, ordinal, translationChecksum(segments)])
    for (const s of segments) await client.query('INSERT INTO translation_source_segments(run_id,source_segment_id,ordinal,batch_ordinal,start_us,end_us,text) VALUES($1,$2,$3,$4,$5,$6,$7)', [run.id, s.id, s.ordinal, ordinal, s.startUs, s.endUs, s.text])
   }
   await scheduleTranslation(client, run.id)
   await client.query("INSERT INTO translation_events(run_id,event_type) VALUES($1,'created')", [run.id])
  }
  await client.query('INSERT INTO translation_idempotency_keys(owner_id,idempotency_key,request_hash,run_id) VALUES($1,$2,$3,$4)', [ownerId, key, requestHash, run.id])
  return translationRunDto(run)
 })
}
export async function scheduleTranslation(client: PoolClient, runId: string): Promise<void> {
 await client.query(`INSERT INTO translation_outbox(run_id,generation,available_at) SELECT id,dispatch_generation,available_at FROM translation_runs WHERE id=$1
 ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL`, [runId])
}
export async function getTranslation(ownerId: string, id: string) { return translationTx(async (c) => translationRunDto(await ownedTranslation(c, ownerId, id))) }
export const getTranslationProgress = getTranslation
export async function listTranslations(ownerId: string, projectId: string, page = 1, pageSize = 20, state = 'all') {
 return translationTx(async (client) => {
  const project = await client.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL', [projectId, ownerId])
  if (!project.rowCount) throw new TranslationError(404, 'TRANSLATION_NOT_FOUND')
  const { rows } = await client.query<TranslationRunRow>(`SELECT r.* FROM translation_runs r JOIN project_media pm ON pm.project_id=r.project_id AND pm.asset_id=r.source_asset_id JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=r.owner_id AND a.deleted_at IS NULL WHERE r.owner_id=$1 AND r.project_id=$2 AND ($3='all' OR ($3='active' AND r.state IN ('queued','translating')) OR ($3='terminal' AND r.state NOT IN ('queued','translating'))) ORDER BY r.created_at DESC,r.id DESC LIMIT $4 OFFSET $5`, [ownerId, projectId, state, pageSize + 1, (page - 1) * pageSize])
  return { runs: rows.slice(0, pageSize).map(translationRunDto), page, pageSize, hasMore: rows.length > pageSize }
 })
}
export async function cancelTranslation(ownerId: string, id: string) {
 return translationTx(async (client) => {
  const run = await ownedTranslation(client, ownerId, id, true)
  if (!['queued', 'translating'].includes(run.state)) return translationRunDto(run)
  const { rows: [updated] } = await client.query<TranslationRunRow>(`UPDATE translation_runs SET cancel_requested_at=now(),state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END,completed_at=CASE WHEN state='queued' THEN now() ELSE completed_at END,updated_at=now() WHERE id=$1 RETURNING *`, [id])
  if (run.state === 'queued') await client.query('DELETE FROM translation_outbox WHERE run_id=$1', [id])
  await client.query("INSERT INTO translation_events(run_id,event_type) VALUES($1,'cancel_requested')", [id])
  return translationRunDto(updated!)
 })
}
export async function retryTranslation(ownerId: string, id: string) {
 return translationTx(async (client) => {
  const run = await ownedTranslation(client, ownerId, id, true)
  if (run.state !== 'failed' || !run.failure_retryable) throw new TranslationError(409, 'TRANSLATION_NOT_RETRYABLE')
  const unsafe = await client.query("SELECT 1 FROM translation_batches WHERE run_id=$1 AND (state IN ('sent','outcome_unknown') OR (state<>'completed' AND attempt_count>=3))", [id])
  if (unsafe.rowCount) throw new TranslationError(409, 'TRANSLATION_NOT_RETRYABLE')
  const active = await client.query("SELECT 1 FROM translation_runs WHERE owner_id=$1 AND state IN ('queued','translating')", [ownerId])
  if (active.rowCount) throw new TranslationError(409, 'TRANSLATION_BUSY')
  await resolveTranslationProvider(client, run.provider_snapshot)
  const { rows: [updated] } = await client.query<TranslationRunRow>("UPDATE translation_runs SET state='queued',completed_at=NULL,cancel_requested_at=NULL,failure_code=NULL,failure_retryable=false,dispatch_generation=dispatch_generation+1,available_at=now(),updated_at=now() WHERE id=$1 RETURNING *", [id])
  await client.query("UPDATE translation_batches SET state='pending' WHERE run_id=$1 AND state='failed'", [id]); await scheduleTranslation(client, id)
  return translationRunDto(updated!)
 })
}
async function selectedVersion(client: PoolClient, run: TranslationRunRow, revision?: number): Promise<TranslationVersionRow> {
 const { rows: [v] } = await client.query<TranslationVersionRow>(`SELECT * FROM translation_versions WHERE run_id=$1 AND sealed AND ${revision === undefined ? 'id=$2' : 'version=$2'}`, [run.id, revision ?? run.active_version_id])
 if (!v) throw new TranslationError(409, 'TRANSLATION_SOURCE_UNREADY')
 return v
}
export async function listTranslationVersions(ownerId: string, id: string) { return translationTx(async (c) => { await ownedTranslation(c, ownerId, id); const { rows } = await c.query<TranslationVersionRow>('SELECT * FROM translation_versions WHERE run_id=$1 AND sealed ORDER BY version DESC', [id]); return { versions: rows.map(translationVersionDto) } }) }
export async function listTranslationSegments(ownerId: string, id: string, page = 1, pageSize = 50, revision?: number) {
 return translationTx(async (c) => { const run = await ownedTranslation(c, ownerId, id); const v = await selectedVersion(c, run, revision); const { rows } = await c.query<TranslationSegmentRow>('SELECT * FROM translation_segments WHERE version_id=$1 ORDER BY ordinal LIMIT $2 OFFSET $3', [v.id, pageSize, (page - 1) * pageSize]); return { version: v.version, versionId: v.id, segments: rows.map(translationSegmentDto), page, pageSize, total: v.segment_count, hasMore: page * pageSize < v.segment_count } })
}
export async function publishTranslationVersion(client: PoolClient, run: TranslationRunRow, segments: readonly { sourceSegmentId: string; ordinal: number; startUs: number; endUs: number; sourceText: string; text: string; provenance: 'provider' | 'manual' }[], version: number, actorId: string | null) {
 const id = randomUUID(), checksum = translationChecksum(segments)
 const { rows: [v] } = await client.query<TranslationVersionRow>(`INSERT INTO translation_versions(id,run_id,version,provenance,segment_count,checksum,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [id, run.id, version, version === 1 ? 'provider' : 'manual', segments.length, checksum, actorId])
 for (const s of segments) await client.query('INSERT INTO translation_segments(version_id,source_segment_id,ordinal,start_us,end_us,source_text,text,provenance) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, s.sourceSegmentId, s.ordinal, s.startUs, s.endUs, s.sourceText, s.text, s.provenance])
 await client.query('UPDATE translation_versions SET sealed=true WHERE id=$1', [id])
 await client.query('UPDATE translation_runs SET active_version_id=$2,updated_at=now() WHERE id=$1', [run.id, id])
 await client.query("INSERT INTO translation_events(run_id,event_type,detail) VALUES($1,'version_created',$2)", [run.id, JSON.stringify({ version, actorId })])
 return v!
}
export async function editTranslationSegment(ownerId: string, id: string, segmentId: string, input: unknown) {
 const body = parseTranslation(translationEditSchema, input)
 return translationTx(async (client) => {
  const run = await ownedTranslation(client, ownerId, id, true), current = await selectedVersion(client, run)
  if (run.state !== 'completed' || current.version !== body.expectedVersion) throw new TranslationError(409, 'TRANSLATION_SEGMENT_CONFLICT')
  const { rows } = await client.query<TranslationSegmentRow>('SELECT * FROM translation_segments WHERE version_id=$1 ORDER BY ordinal', [current.id])
  const target = rows.find((s) => s.id === segmentId)
  if (!target) {
   const stale = await client.query('SELECT 1 FROM translation_segments s JOIN translation_versions v ON v.id=s.version_id WHERE v.run_id=$1 AND s.id=$2', [id, segmentId])
   throw new TranslationError(stale.rowCount ? 409 : 404, stale.rowCount ? 'TRANSLATION_SEGMENT_CONFLICT' : 'TRANSLATION_NOT_FOUND')
  }
  const segments = rows.map((s) => ({ sourceSegmentId: s.source_segment_id, ordinal: s.ordinal, startUs: Number(s.start_us), endUs: Number(s.end_us), sourceText: s.source_text, text: s.id === segmentId ? body.text : s.text, provenance: s.id === segmentId ? 'manual' as const : s.provenance }))
  const version = await publishTranslationVersion(client, run, segments, current.version + 1, ownerId)
  const { rows: [segment] } = await client.query<TranslationSegmentRow>('SELECT * FROM translation_segments WHERE version_id=$1 AND source_segment_id=$2', [version.id, target.source_segment_id])
  return { version: translationVersionDto(version), segment: translationSegmentDto(segment!) }
 })
}
export async function exportTranslation(ownerId: string, id: string, format: 'srt' | 'vtt', revision?: number) {
 return translationTx(async (c) => { const run = await ownedTranslation(c, ownerId, id), version = await selectedVersion(c, run, revision); const { rows } = await c.query<TranslationSegmentRow>('SELECT * FROM translation_segments WHERE version_id=$1 ORDER BY ordinal', [version.id]); const segments = rows.map(translationSegmentDto); return { body: exportTranslatedRevision(segments, version.version, run.target_language, format), version: version.version, language: run.target_language } })
}
export async function translationBatchSource(client: PoolClient, runId: string, ordinal: number): Promise<TranslationSourceSegment[]> {
 const { rows } = await client.query<{ source_segment_id: string; ordinal: number; start_us: string; end_us: string; text: string }>('SELECT * FROM translation_source_segments WHERE run_id=$1 AND batch_ordinal=$2 ORDER BY ordinal', [runId, ordinal])
 return rows.map((s) => ({ id: s.source_segment_id, ordinal: s.ordinal, startUs: Number(s.start_us), endUs: Number(s.end_us), text: s.text }))
}
