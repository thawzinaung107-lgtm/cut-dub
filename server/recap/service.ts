import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { RECAP_CONTRACT_VERSION, RECAP_ADAPTER_VERSION, RECAP_PROMPT_VERSION, recapLanguageSchema, recapCreateSchema, recapEditSchema, type RecapRun, type RecapVersion, type RecapLine, type RecapSourceSegment, type RecapOutputLine } from '../../shared/recap.js'
import { resolveRecapProvider, type RecapProviderSnapshot } from '../ai/gateway.js'
import { exportRecapRevision } from './export.js'
import { planRecapBatches } from './batching.js'
import { RecapError, parseRecap, recapChecksum, uuid } from './schema.js'
export { RecapError, recapCreateSchema, recapEditSchema }
export { recapListQuerySchema, recapLineQuerySchema, recapExportQuerySchema } from './schema.js'
export interface RecapRunRow {
 id: string; owner_id: string; project_id: string; source_asset_id: string; source_kind: 'transcript' | 'translation'; source_run_id: string; source_version_id: string;
 source_language: string; target_language: string; style: RecapRun['style']; length: RecapRun['length']; provider_id: string; provider_snapshot: RecapProviderSnapshot; execution_key: string;
 source_checksum: string; contract_version: number; adapter_version: number; prompt_version: number; state: RecapRun['state'];
 progress: number; batch_count: number; completed_batch_count: number; segment_count: number; active_version_id: string | null;
 dispatch_generation: number; available_at: Date; lease_token: string | null; lease_expires_at: Date | null; cancel_requested_at: Date | null;
 failure_code: string | null; failure_retryable: boolean; created_at: Date; completed_at: Date | null
}
export interface RecapVersionRow { id: string; run_id: string; version: number; provenance: 'provider' | 'manual'; line_count: number; checksum: string; created_by: string | null; created_at: Date; sealed: boolean }
export interface RecapLineRow { id: string; version_id: string; ordinal: number; text: string; source_segment_ids: string[]; grounding: 'source' | 'connective'; start_us: string | null; end_us: string | null; provenance: 'provider' | 'manual' }
export async function recapTx<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
 const client = await pool.connect()
 try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='1000ms'"); const result = await operation(client); await client.query('COMMIT'); return result }
 catch (error) { await client.query('ROLLBACK'); const code = error instanceof Error && 'code' in error ? error.code : undefined; if (code === '55P03' || code === '40P01' || code === '23505') throw new RecapError(409, 'RECAP_BUSY'); throw error }
 finally { client.release() }
}
/** A selected immutable revision remains valid when a newer source revision is published. */
export async function recapSourceLive(client: PoolClient, run: Pick<RecapRunRow, 'owner_id' | 'project_id' | 'source_asset_id' | 'source_kind' | 'source_run_id' | 'source_version_id'>): Promise<boolean> {
 const identity = [run.source_run_id, run.source_version_id, run.owner_id, run.project_id, run.source_asset_id]
 if (run.source_kind === 'transcript') {
  const result = await client.query(`SELECT 1 FROM transcription_runs t JOIN transcript_versions v ON v.run_id=t.id
   JOIN projects p ON p.id=t.project_id AND p.owner_id=t.owner_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
   JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=t.source_asset_id
   JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=t.owner_id AND a.deleted_at IS NULL
   WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4 AND t.source_asset_id=$5 AND t.state IN ('completed','completed_with_warnings') AND v.state='published'`, identity)
  return !!result.rowCount
 }
 const result = await client.query(`SELECT 1 FROM translation_runs t JOIN translation_versions v ON v.run_id=t.id
  JOIN transcription_runs s ON s.id=t.transcript_run_id AND s.owner_id=t.owner_id AND s.project_id=t.project_id AND s.source_asset_id=t.source_asset_id AND s.state IN ('completed','completed_with_warnings')
  JOIN transcript_versions sv ON sv.id=t.source_version_id AND sv.run_id=s.id AND sv.state='published'
  JOIN projects p ON p.id=t.project_id AND p.owner_id=t.owner_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
  JOIN project_media pm ON pm.project_id=p.id AND pm.asset_id=t.source_asset_id
  JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=t.owner_id AND a.deleted_at IS NULL
  WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4 AND t.source_asset_id=$5 AND t.state='completed' AND v.sealed`, identity)
 return !!result.rowCount
}
export async function ownedRecap(client: PoolClient, ownerId: string, id: string, lock = false): Promise<RecapRunRow> {
 const { rows: [run] } = await client.query<RecapRunRow>(`SELECT * FROM recap_runs WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, ownerId])
 if (!run || !await recapSourceLive(client, run)) throw new RecapError(404, 'RECAP_NOT_FOUND')
 return run
}
export function recapRunDto(r: RecapRunRow): RecapRun { return { id: r.id, projectId: r.project_id, sourceKind: r.source_kind, sourceRunId: r.source_run_id, sourceVersionId: r.source_version_id, sourceLanguage: r.source_language, targetLanguage: r.target_language, style: r.style, length: r.length, state: r.state, progress: r.progress, batchCount: r.batch_count, completedBatches: r.completed_batch_count, segmentCount: r.segment_count, providerId: r.provider_id, provider: r.provider_snapshot.provider, model: r.provider_snapshot.model, protocol: r.provider_snapshot.protocol, contractVersion: r.contract_version, adapterVersion: r.adapter_version, promptVersion: r.prompt_version, activeVersionId: r.active_version_id, failure: r.failure_code ? { code: r.failure_code, retryable: r.failure_retryable } : null, createdAt: r.created_at.toISOString(), completedAt: r.completed_at?.toISOString() ?? null } }
export function recapVersionDto(r: RecapVersionRow): RecapVersion { return { id: r.id, runId: r.run_id, version: r.version, provenance: r.provenance, lineCount: r.line_count, checksum: r.checksum, createdBy: r.created_by, createdAt: r.created_at.toISOString() } }
export function recapLineDto(r: RecapLineRow): RecapLine { return { id: r.id, versionId: r.version_id, ordinal: r.ordinal, text: r.text, sourceSegmentIds: r.source_segment_ids, grounding: r.grounding, startUs: r.start_us === null ? null : Number(r.start_us), endUs: r.end_us === null ? null : Number(r.end_us), provenance: r.provenance } }
export async function recapProviderPreview(ownerId: string, projectId: string) { return recapTx(async (c) => { const owned = await c.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL', [projectId, ownerId]); if (!owned.rowCount) throw new RecapError(404, 'RECAP_NOT_FOUND'); const p = await resolveRecapProvider(c); return { providerId: p.providerId, provider: p.provider, model: p.model, protocol: p.protocol } }) }
export async function createRecap(ownerId: string, projectId: string, key: string, input: unknown) {
 const body = parseRecap(recapCreateSchema, input); key = parseRecap(uuid, key)
 const requestHash = recapChecksum({ projectId, ...body })
 return recapTx(async (c) => {
  await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
  const { rows: [prior] } = await c.query<{ request_hash: string; run_id: string }>('SELECT request_hash,run_id FROM recap_idempotency_keys WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, key])
  if (prior) { if (prior.request_hash !== requestHash) throw new RecapError(409, 'IDEMPOTENCY_CONFLICT'); return recapRunDto(await ownedRecap(c, ownerId, prior.run_id)) }
  const transcript = body.sourceKind === 'transcript'
  const { rows: [selected] } = await c.query<{ source_asset_id: string; segment_count: number; language: string }>(transcript ? `SELECT t.source_asset_id,v.segment_count,coalesce(v.language,t.detected_language,t.requested_language,'und') AS language FROM transcription_runs t JOIN transcript_versions v ON v.run_id=t.id WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4` : `SELECT t.source_asset_id,v.segment_count,t.target_language AS language FROM translation_runs t JOIN translation_versions v ON v.run_id=t.id WHERE t.id=$1 AND v.id=$2 AND t.owner_id=$3 AND t.project_id=$4`, [body.sourceRunId, body.sourceVersionId, ownerId, projectId])
  if (!selected) throw new RecapError(404, 'RECAP_NOT_FOUND')
  const sourceLanguage = recapLanguageSchema.safeParse(selected.language)
  if (!sourceLanguage.success || selected.segment_count < 1 || selected.segment_count > 100000) throw new RecapError(409, 'RECAP_SOURCE_UNREADY')
  selected.language = sourceLanguage.data
  const identity = { owner_id: ownerId, project_id: projectId, source_asset_id: selected.source_asset_id, source_kind: body.sourceKind, source_run_id: body.sourceRunId, source_version_id: body.sourceVersionId }
  if (!await recapSourceLive(c, identity)) throw new RecapError(409, 'RECAP_SOURCE_UNREADY')
  const provider = await resolveRecapProvider(c)
  if (provider.providerId !== body.expectedProviderId) throw new RecapError(409, 'RECAP_PROVIDER_CHANGED')
  const { rows } = await c.query<{ id: string; ordinal: number; start_us: string; end_us: string; text: string }>(`SELECT id,ordinal,start_us,end_us,text FROM ${transcript ? 'transcript_segments' : 'translation_segments'} WHERE version_id=$1 ORDER BY ordinal,id LIMIT 100001`, [body.sourceVersionId])
  const source = rows.map((s) => ({ id: s.id, ordinal: s.ordinal, startUs: Number(s.start_us), endUs: Number(s.end_us), text: s.text }))
  if (source.length !== selected.segment_count) throw new RecapError(409, 'RECAP_SOURCE_UNREADY')
  const batches = planRecapBatches(source, provider), checksum = recapChecksum(source)
  const executionKey = recapChecksum({ ...identity, checksum, sourceLanguage: selected.language, targetLanguage: body.targetLanguage, style: body.style, length: body.length, provider })
  const replay = await c.query<RecapRunRow>('SELECT * FROM recap_runs WHERE owner_id=$1 AND execution_key=$2', [ownerId, executionKey])
  let run = replay.rows[0]
  if (!run) {
   if ((await c.query("SELECT 1 FROM recap_runs WHERE owner_id=$1 AND state IN ('queued','generating')", [ownerId])).rowCount) throw new RecapError(409, 'RECAP_BUSY')
   const inserted = await c.query<RecapRunRow>(`INSERT INTO recap_runs(owner_id,project_id,source_asset_id,source_kind,source_run_id,source_version_id,source_language,target_language,style,length,provider_id,provider_snapshot,execution_key,source_checksum,contract_version,adapter_version,prompt_version,batch_count,segment_count)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`, [ownerId, projectId, selected.source_asset_id, body.sourceKind, body.sourceRunId, body.sourceVersionId, selected.language, body.targetLanguage, body.style, body.length, provider.providerId, JSON.stringify(provider), executionKey, checksum, RECAP_CONTRACT_VERSION, RECAP_ADAPTER_VERSION, RECAP_PROMPT_VERSION, batches.length, source.length])
   run = inserted.rows[0]!
   for (const [ordinal, segments] of batches.entries()) {
    await c.query('INSERT INTO recap_batches(run_id,ordinal,source_checksum) VALUES($1,$2,$3)', [run.id, ordinal, recapChecksum(segments)])
    for (const s of segments) await c.query('INSERT INTO recap_source_segments(run_id,source_segment_id,ordinal,batch_ordinal,start_us,end_us,text) VALUES($1,$2,$3,$4,$5,$6,$7)', [run.id, s.id, s.ordinal, ordinal, s.startUs, s.endUs, s.text])
   }
   await scheduleRecap(c, run.id); await c.query("INSERT INTO recap_events(run_id,event_type) VALUES($1,'created')", [run.id])
  }
  await c.query('INSERT INTO recap_idempotency_keys(owner_id,idempotency_key,request_hash,run_id) VALUES($1,$2,$3,$4)', [ownerId, key, requestHash, run.id])
  return recapRunDto(run)
 })
}
export async function scheduleRecap(c: PoolClient, runId: string): Promise<void> { await c.query(`INSERT INTO recap_outbox(run_id,generation,available_at) SELECT id,dispatch_generation,available_at FROM recap_runs WHERE id=$1 ON CONFLICT(run_id) DO UPDATE SET generation=EXCLUDED.generation,available_at=EXCLUDED.available_at,published_at=NULL`, [runId]) }
export async function getRecap(ownerId: string, id: string) { return recapTx(async (c) => recapRunDto(await ownedRecap(c, ownerId, id))) }
export const getRecapProgress = getRecap
export async function listRecaps(ownerId: string, projectId: string, page = 1, pageSize = 20, state = 'all', sourceKind?: 'transcript' | 'translation', sourceRunId?: string) {
 return recapTx(async (c) => {
  if (!(await c.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL', [projectId, ownerId])).rowCount) throw new RecapError(404, 'RECAP_NOT_FOUND')
  const { rows } = await c.query<RecapRunRow>(`SELECT r.* FROM recap_runs r JOIN project_media pm ON pm.project_id=r.project_id AND pm.asset_id=r.source_asset_id JOIN media_assets a ON a.id=pm.asset_id AND a.owner_id=r.owner_id AND a.deleted_at IS NULL
   WHERE r.owner_id=$1 AND r.project_id=$2 AND ($3='all' OR ($3='active' AND r.state IN ('queued','generating')) OR ($3='terminal' AND r.state NOT IN ('queued','generating'))) AND ($4::text IS NULL OR r.source_kind=$4) AND ($5::uuid IS NULL OR r.source_run_id=$5)
   AND ((r.source_kind='transcript' AND EXISTS(SELECT 1 FROM transcription_runs t JOIN transcript_versions v ON v.run_id=t.id WHERE t.id=r.source_run_id AND v.id=r.source_version_id AND t.owner_id=r.owner_id AND t.project_id=r.project_id AND t.source_asset_id=r.source_asset_id AND t.state IN ('completed','completed_with_warnings') AND v.state='published'))
    OR (r.source_kind='translation' AND EXISTS(SELECT 1 FROM translation_runs t JOIN translation_versions v ON v.run_id=t.id JOIN transcription_runs s ON s.id=t.transcript_run_id AND s.owner_id=t.owner_id AND s.project_id=t.project_id AND s.source_asset_id=t.source_asset_id JOIN transcript_versions sv ON sv.id=t.source_version_id AND sv.run_id=s.id WHERE t.id=r.source_run_id AND v.id=r.source_version_id AND t.owner_id=r.owner_id AND t.project_id=r.project_id AND t.source_asset_id=r.source_asset_id AND t.state='completed' AND v.sealed AND s.state IN ('completed','completed_with_warnings') AND sv.state='published')))
   ORDER BY r.created_at DESC,r.id DESC LIMIT $6 OFFSET $7`, [ownerId, projectId, state, sourceKind ?? null, sourceRunId ?? null, pageSize + 1, (page - 1) * pageSize])
  return { runs: rows.slice(0, pageSize).map(recapRunDto), page, pageSize, hasMore: rows.length > pageSize }
 })
}
export async function cancelRecap(ownerId: string, id: string) { return recapTx(async (c) => {
 const run = await ownedRecap(c, ownerId, id, true)
 if (!['queued', 'generating'].includes(run.state)) return recapRunDto(run)
 const { rows: [updated] } = await c.query<RecapRunRow>(`UPDATE recap_runs SET cancel_requested_at=now(),state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END,completed_at=CASE WHEN state='queued' THEN now() ELSE completed_at END,updated_at=now() WHERE id=$1 RETURNING *`, [id])
 if (run.state === 'queued') await c.query('DELETE FROM recap_outbox WHERE run_id=$1', [id])
 await c.query("INSERT INTO recap_events(run_id,event_type) VALUES($1,'cancel_requested')", [id]); return recapRunDto(updated!)
}) }
export async function retryRecap(ownerId: string, id: string) { return recapTx(async (c) => {
 const run = await ownedRecap(c, ownerId, id, true)
 if (run.state !== 'failed' || !run.failure_retryable) throw new RecapError(409, 'RECAP_NOT_RETRYABLE')
 if ((await c.query("SELECT 1 FROM recap_batches WHERE run_id=$1 AND (state IN ('sent','outcome_unknown') OR (state<>'completed' AND attempt_count>=3))", [id])).rowCount) throw new RecapError(409, 'RECAP_NOT_RETRYABLE')
 if ((await c.query("SELECT 1 FROM recap_runs WHERE owner_id=$1 AND state IN ('queued','generating')", [ownerId])).rowCount) throw new RecapError(409, 'RECAP_BUSY')
 await resolveRecapProvider(c, run.provider_snapshot)
 const { rows: [updated] } = await c.query<RecapRunRow>("UPDATE recap_runs SET state='queued',completed_at=NULL,cancel_requested_at=NULL,failure_code=NULL,failure_retryable=false,dispatch_generation=dispatch_generation+1,available_at=now(),updated_at=now() WHERE id=$1 RETURNING *", [id])
 await c.query("UPDATE recap_batches SET state='pending' WHERE run_id=$1 AND state='failed'", [id]); await scheduleRecap(c, id); return recapRunDto(updated!)
}) }
async function selectedVersion(c: PoolClient, run: RecapRunRow, revision?: number): Promise<RecapVersionRow> {
 const { rows: [v] } = await c.query<RecapVersionRow>(`SELECT * FROM recap_versions WHERE run_id=$1 AND sealed AND ${revision === undefined ? 'id=$2' : 'version=$2'}`, [run.id, revision ?? run.active_version_id])
 if (!v) throw new RecapError(409, 'RECAP_SOURCE_UNREADY'); return v
}
export async function listRecapVersions(ownerId: string, id: string) { return recapTx(async (c) => { await ownedRecap(c, ownerId, id); const { rows } = await c.query<RecapVersionRow>('SELECT * FROM recap_versions WHERE run_id=$1 AND sealed ORDER BY version DESC', [id]); return { versions: rows.map(recapVersionDto) } }) }
export async function listRecapLines(ownerId: string, id: string, page = 1, pageSize = 50, revision?: number) { return recapTx(async (c) => { const run = await ownedRecap(c, ownerId, id), v = await selectedVersion(c, run, revision); const { rows } = await c.query<RecapLineRow>('SELECT * FROM recap_lines WHERE version_id=$1 ORDER BY ordinal LIMIT $2 OFFSET $3', [v.id, pageSize, (page - 1) * pageSize]); return { version: v.version, versionId: v.id, lines: rows.map(recapLineDto), page, pageSize, total: v.line_count, hasMore: page * pageSize < v.line_count } }) }
export type RecapPublishLine = RecapOutputLine & { id?: string; provenance: 'provider' | 'manual' }
/** SQL derives timings from the pinned source and verifies every reference. */
export async function publishRecapVersion(c: PoolClient, run: RecapRunRow, lines: readonly RecapPublishLine[], version: number, actorId: string | null) {
 const id = randomUUID()
 const { rows: [v] } = await c.query<RecapVersionRow>('INSERT INTO recap_versions(id,run_id,version,provenance,line_count,checksum,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [id, run.id, version, version === 1 ? 'provider' : 'manual', lines.length, recapChecksum(lines), actorId])
 for (const [ordinal, line] of lines.entries()) await c.query('INSERT INTO recap_lines(id,version_id,ordinal,text,source_segment_ids,grounding,provenance) VALUES($1,$2,$3,$4,$5,$6,$7)', [line.id ?? randomUUID(), id, ordinal, line.text, line.sourceSegmentIds, line.grounding, line.provenance])
 await c.query('UPDATE recap_versions SET sealed=true WHERE id=$1', [id]); await c.query('UPDATE recap_runs SET active_version_id=$2,updated_at=now() WHERE id=$1', [run.id, id])
 await c.query("INSERT INTO recap_events(run_id,event_type,detail) VALUES($1,'version_created',$2)", [run.id, JSON.stringify({ version, actorId })]); return v!
}
export async function editRecapLines(ownerId: string, id: string, input: unknown) {
 const body = parseRecap(recapEditSchema, input)
 return recapTx(async (c) => {
  const run = await ownedRecap(c, ownerId, id, true), current = await selectedVersion(c, run)
  if (run.state !== 'completed' || current.version !== body.expectedVersion) throw new RecapError(409, 'RECAP_VERSION_CONFLICT')
  const { rows } = await c.query<RecapLineRow>('SELECT * FROM recap_lines WHERE version_id=$1 ORDER BY ordinal', [current.id])
  let lines: RecapPublishLine[] = rows.map((r) => ({ id: r.id, text: r.text, sourceSegmentIds: r.source_segment_ids, grounding: r.grounding, provenance: r.provenance }))
  if (body.op === 'text' || body.op === 'delete') {
   const index = lines.findIndex((l) => l.id === body.lineId)
   if (index < 0) throw new RecapError(404, 'RECAP_NOT_FOUND')
   if (body.op === 'text') lines[index] = { ...lines[index]!, text: body.text, provenance: 'manual' }
   else lines.splice(index, 1)
  } else if (body.op === 'insert') {
   if (body.index > lines.length) throw new RecapError(400, 'INVALID_RECAP_REQUEST')
   const refs = await c.query<{ source_segment_id: string }>('SELECT source_segment_id FROM recap_source_segments WHERE run_id=$1 AND source_segment_id=ANY($2::uuid[])', [id, body.sourceSegmentIds])
   if (refs.rows.length !== body.sourceSegmentIds.length) throw new RecapError(400, 'INVALID_RECAP_REQUEST')
   lines.splice(body.index, 0, { id: randomUUID(), text: body.text, sourceSegmentIds: body.sourceSegmentIds, grounding: body.grounding, provenance: 'manual' })
  } else {
   const byId = new Map(lines.map((l) => [l.id!, l]))
   if (body.lineIds.length !== lines.length || new Set(body.lineIds).size !== lines.length || body.lineIds.some((lineId) => !byId.has(lineId))) throw new RecapError(400, 'INVALID_RECAP_REQUEST')
   lines = body.lineIds.map((lineId) => ({ ...byId.get(lineId)!, provenance: 'manual' }))
  }
  const version = await publishRecapVersion(c, run, lines, current.version + 1, ownerId)
  return { version: recapVersionDto(version) }
 })
}
export async function exportRecap(ownerId: string, id: string, revision?: number) { return recapTx(async (c) => { const run = await ownedRecap(c, ownerId, id), version = await selectedVersion(c, run, revision); const { rows } = await c.query<RecapLineRow>('SELECT * FROM recap_lines WHERE version_id=$1 ORDER BY ordinal', [version.id]); return { body: exportRecapRevision(rows), version: version.version, language: run.target_language } }) }
export async function recapBatchSource(c: PoolClient, runId: string, ordinal: number): Promise<RecapSourceSegment[]> { const { rows } = await c.query<{ source_segment_id: string; ordinal: number; start_us: string; end_us: string; text: string }>('SELECT * FROM recap_source_segments WHERE run_id=$1 AND batch_ordinal=$2 ORDER BY ordinal', [runId, ordinal]); return rows.map((s) => ({ id: s.source_segment_id, ordinal: s.ordinal, startUs: Number(s.start_us), endUs: Number(s.end_us), text: s.text })) }
