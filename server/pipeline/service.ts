import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Queue } from 'bullmq'
import { pool } from '../../db/client.js'
import {
  ALGORITHM_VERSIONS, PRESETS, analysisManifestSchema, algorithms, assetCanonical, assertRunTransition, assertStageTransition,
  configCanonical, definitionCanonical, pipelineCreateSchema, readinessReport, stageInput,
  type AnalysisManifest, type PipelineDetailDto, type PipelineInput, type PipelinePreset, type PipelineRunDto, type PipelineStageDto,
  type PipelineRunState, type PipelineStageState, type StageKind,
} from '../../shared/pipeline.js'
import type { ProcessingInput, ProcessingManifest, ProcessingType, ProbeMetadata } from '../../shared/processing.js'
import { createJob, cancelJob, ProcessingError } from '../processing/service.js'
import { createProcessingQueue, dispatchOutbox, type QueuePayload } from '../processing/queue.js'
import { getPipelineConfig, type PipelineConfig } from './config.js'

export type ProcessingQueue = Queue<QueuePayload>
export class PipelineError extends Error {
  constructor(public readonly status: 400 | 404 | 409 | 413 | 500 | 503, public readonly code: string) { super(code); this.name = 'PipelineError' }
}

interface RunRow {
  id: string; owner_id: string; project_id: string; source_asset_id: string; preset: PipelinePreset; preset_version: number; pipeline_version: number
  input_config: PipelineInput & { reuseAudioArtifactId?: string }; state: PipelineRunState; progress: number; current_stage: string | null
  required_stages: StageKind[]; optional_stages: StageKind[]; idempotency_key: string; output_manifest_ref: string | null; reused_from_run_id: string | null
  failure_code: string | null; failure_retryable: boolean; cancel_requested_at: Date | null
  source_fingerprint: string; created_at: Date; started_at: Date | null; completed_at: Date | null; project_title?: string; source_name?: string
}
interface StageRow {
  id: string; run_id: string; stage_key: string; kind: StageKind; ordinal: number; required: boolean; weight: number; job_id: string | null
  job_type: string | null; state: PipelineStageState; progress: number | null; indeterminate: boolean; error_code: string | null
  retryable: boolean; started_at: Date | null; completed_at: Date | null; duration_ms: string | number | null; depends_on: string[]; job_generation: number
}
interface AssetRow {
  id: string; final_etag: string | null; size: string; checksum: string | null; media_type: string; duration: number | null
  upload_status: string; validation_status: string; deleted_at: Date | null; codec_metadata: Record<string, unknown> | null
}

const terminalRun = (state: PipelineRunState) => ['cancelled', 'completed', 'completed_with_warnings', 'failed'].includes(state)
const terminalStage = (state: PipelineStageState) => ['completed', 'skipped', 'cancelled', 'failed'].includes(state)
const json = (value: unknown) => JSON.stringify(value)
/** Deterministic per-run/stage/generation idempotency key for the underlying processing job. */
/** sha256 of an isomorphic canonical string; only the server ever hashes shared contracts. */
const digest = (canonical: string): string => createHash('sha256').update(canonical).digest('hex')
const assetFingerprint = (asset: Parameters<typeof assetCanonical>[0]) => digest(assetCanonical(asset))
const configChecksum = (preset: Parameters<typeof configCanonical>[0], config: Parameters<typeof configCanonical>[1], algos: Parameters<typeof configCanonical>[2]) => digest(configCanonical(preset, config, algos))
const definitionChecksum = (definition: Parameters<typeof definitionCanonical>[0]) => digest(definitionCanonical(definition))
const pipelineJobKey = (runId: string, stageKey: string, generation: number): string => {
  const hex = digest(`${runId}:${stageKey}:${generation}`)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
const iso = (value: Date | null) => value?.toISOString() ?? null
/** Classify a scheduling fault. Infrastructure faults stay retryable; contract faults do not. */
const failOf = (error: unknown) => {
  if (error instanceof ProcessingError) return { code: error.code, retryable: error.status === 503 }
  if (error instanceof PipelineError) return { code: error.code, retryable: error.status === 503 }
  return { code: 'PIPELINE_INTERNAL', retryable: true }
}

async function pipelineTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '500ms'")
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === '55P03' || code === '40P01') throw new PipelineError(503, 'PIPELINE_BUSY')
    if (code === '23505') throw new PipelineError(409, 'PIPELINE_ACTIVE_LIMIT')
    throw error
  } finally { client.release() }
}

async function ownedRun(client: PoolClient, ownerId: string, runId: string, lock = false): Promise<RunRow> {
  const { rows: [run] } = await client.query<RunRow>(`SELECT r.*,p.title AS project_title,a.display_name AS source_name FROM pipeline_runs r JOIN projects p ON p.id=r.project_id AND p.owner_id=r.owner_id JOIN media_assets a ON a.id=r.source_asset_id AND a.owner_id=r.owner_id WHERE r.id=$1 AND r.owner_id=$2${lock ? ' FOR UPDATE OF r' : ''}`, [runId, ownerId])
  if (!run) throw new PipelineError(404, 'PIPELINE_NOT_FOUND')
  return run
}

async function stages(client: PoolClient, runId: string): Promise<StageRow[]> {
  const { rows } = await client.query<StageRow>(`SELECT s.*,coalesce(array_agg(d2.stage_key ORDER BY d2.ordinal) FILTER (WHERE d2.stage_key IS NOT NULL),'{}') AS depends_on FROM pipeline_stages s LEFT JOIN pipeline_stage_dependencies d ON d.stage_id=s.id LEFT JOIN pipeline_stages d2 ON d2.id=d.depends_on_stage_id WHERE s.run_id=$1 GROUP BY s.id ORDER BY s.ordinal,s.id`, [runId])
  return rows
}

async function event(client: PoolClient, runId: string, stageId: string | null, type: string, detail: Record<string, unknown> | null = null) {
  await client.query('INSERT INTO pipeline_events(run_id,stage_id,event_type,detail) VALUES($1,$2,$3,$4)', [runId, stageId, type, detail ? json(detail) : null])
}

function counts(rows: StageRow[]) {
  const result = { total: rows.length, pending: 0, ready: 0, queued: 0, running: 0, completed: 0, failed: 0, skipped: 0, cancelled: 0 }
  for (const row of rows) result[row.state] += 1
  return result
}

/** Weighted progress from persisted stage state, never from a timer. */
function runProgress(rows: StageRow[], config: PipelineConfig) {
  const total = rows.reduce((sum, row) => sum + row.weight, 0)
  const value = total ? rows.reduce((sum, row) => sum + row.weight * (row.state === 'completed' || row.state === 'skipped' ? 100 : row.progress ?? 0), 0) / total : 0
  const measured = rows.filter((row) => row.state === 'completed' && row.duration_ms !== null), remaining = rows.filter((row) => !terminalStage(row.state) && row.state !== 'failed')
  const doneWeight = measured.reduce((sum, row) => sum + row.weight, 0)
  const perWeight = measured.length >= config.etaMinimumSamples && doneWeight > 0 ? measured.reduce((sum, row) => sum + Number(row.duration_ms) * row.weight, 0) / doneWeight : null
  return { progress: Math.max(0, Math.min(100, Math.floor(value))), estimatedRemainingMs: perWeight === null || !remaining.length ? null : Math.ceil(perWeight * remaining.reduce((sum, row) => sum + row.weight, 0)) }
}

function dto(run: RunRow, rows: StageRow[], config: PipelineConfig): PipelineRunDto {
  const { progress, estimatedRemainingMs } = runProgress(rows, config)
  const current = rows.find((row) => row.state === 'running') ?? rows.find((row) => row.state === 'queued') ?? rows.find((row) => row.state === 'ready')
  const start = (run.started_at ?? run.created_at).getTime()
  const { reuseAudioArtifactId: _reuse, ...publicConfig } = run.input_config
  void _reuse
  return {
    id: run.id, projectId: run.project_id, assetId: run.source_asset_id, preset: run.preset, presetVersion: run.preset_version, state: run.state,
    progress: run.state === 'completed' || run.state === 'completed_with_warnings' ? 100 : progress, currentStage: current?.stage_key ?? run.current_stage,
    indeterminate: Boolean(current?.indeterminate), projectTitle: run.project_title ?? '', sourceName: run.source_name ?? '',
    requiredStages: run.required_stages, optionalStages: run.optional_stages, counts: counts(rows), config: publicConfig,
    createdAt: run.created_at.toISOString(), startedAt: iso(run.started_at), completedAt: iso(run.completed_at), cancelRequestedAt: iso(run.cancel_requested_at),
    elapsedMs: Math.max(0, (run.completed_at?.getTime() ?? Date.now()) - start), estimatedRemainingMs,
    failure: run.failure_code ? { code: run.failure_code, retryable: run.failure_retryable } : null,
    manifestId: run.output_manifest_ref, reusedFromRunId: run.reused_from_run_id, stageCount: rows.length,
  }
}

const stageDto = (row: StageRow): PipelineStageDto => ({
  key: row.stage_key, kind: row.kind, ordinal: row.ordinal, required: row.required, weight: row.weight, state: row.state, jobId: row.job_id,
  jobType: row.job_type, progress: row.progress, indeterminate: row.indeterminate, errorCode: row.error_code, retryable: row.retryable,
  dependsOn: row.depends_on, startedAt: iso(row.started_at), completedAt: iso(row.completed_at), durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
})

async function readyAsset(client: PoolClient, ownerId: string, projectId: string, assetId: string): Promise<AssetRow> {
  const { rows: [asset] } = await client.query<AssetRow>('SELECT a.* FROM media_assets a JOIN project_media pm ON pm.asset_id=a.id AND pm.project_id=$2 JOIN projects p ON p.id=pm.project_id AND p.owner_id=$3 AND p.deleted_at IS NULL AND p.archived_at IS NULL WHERE a.id=$1 AND a.owner_id=$3 FOR UPDATE OF a', [assetId, projectId, ownerId])
  if (!asset || asset.deleted_at) throw new PipelineError(404, 'MEDIA_NOT_FOUND')
  if (asset.upload_status !== 'complete' || asset.validation_status !== 'pending_validation' || !asset.final_etag || !asset.checksum) throw new PipelineError(409, 'MEDIA_NOT_READY')
  if (asset.media_type !== 'video' && asset.media_type !== 'audio') throw new PipelineError(409, 'PROCESSING_MEDIA_UNSUPPORTED')
  return asset
}

/** A completed run is reusable only when source identity, owner, configuration and algorithm versions all match. */
async function reusableRun(client: PoolClient, ownerId: string, projectId: string, assetId: string, fingerprint: string, checksum: string, preset: PipelinePreset) {
  const { rows: [candidate] } = await client.query<RunRow>(`SELECT r.*,p.title AS project_title,a.display_name AS source_name FROM pipeline_runs r JOIN projects p ON p.id=r.project_id AND p.owner_id=r.owner_id AND p.deleted_at IS NULL JOIN media_assets a ON a.id=r.source_asset_id AND a.owner_id=r.owner_id AND a.deleted_at IS NULL WHERE r.owner_id=$1 AND r.project_id=$2 AND r.source_asset_id=$3 AND r.source_fingerprint=$4 AND r.preset=$5 AND r.state IN ('completed','completed_with_warnings') AND r.output_manifest_ref IS NOT NULL ORDER BY r.completed_at DESC LIMIT 1`, [ownerId, projectId, assetId, fingerprint, preset])
  if (!candidate) return null
  if (checksum !== configChecksum(preset, cleanConfig(candidate.input_config), algorithms())) return null
  const rows = await stages(client, candidate.id)
  if (rows.some((row) => row.state !== 'completed' && row.state !== 'skipped')) return null
  const { rows: [stored] } = await client.query<{ manifest: AnalysisManifest }>('SELECT manifest FROM pipeline_manifests WHERE run_id=$1', [candidate.id])
  const previous = stored?.manifest
  // JSONB round-trips lose key order, so algorithm maps are compared by sorted entries, never by
  // their serialized text.
  const sameAlgorithms = previous && JSON.stringify(Object.entries(previous.versions.algorithms).sort()) === JSON.stringify(Object.entries(ALGORITHM_VERSIONS).sort())
  if (!previous || previous.versions.preset !== PRESETS[preset].version || !sameAlgorithms) return null
  return { run: candidate, stages: rows, manifest: previous }
}

function cleanConfig(input: PipelineInput & { reuseAudioArtifactId?: string }) {
  const { reuseAudioArtifactId: _internal, ...rest } = input
  void _internal
  return rest
}

export async function createPipeline(ownerId: string, projectId: string, idempotencyKey: string, body: unknown) {
  const parsed = pipelineCreateSchema.safeParse(body)
  if (!parsed.success) throw new PipelineError(400, 'INVALID_PIPELINE_REQUEST')
  const { assetId, preset, config = {} } = parsed.data
  const definition = PRESETS[preset]
  const supported = new Set(definition.stages.flatMap((stage) => stage.configKeys))
  if (Object.keys(config).some((key) => !supported.has(key as keyof PipelineInput))) throw new PipelineError(400, 'INVALID_PIPELINE_CONFIG')
  const result = await pipelineTransaction(async (client) => {
    const { rowCount } = await client.query<{ id: string }>('SELECT id FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE', [projectId, ownerId])
    if (!rowCount) throw new PipelineError(404, 'PROJECT_NOT_FOUND')
    // Owner lock serializes idempotent replays, reuse checks and active-run admission across projects.
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerId])
    const asset = await readyAsset(client, ownerId, projectId, assetId)
    const fingerprint = assetFingerprint({ id: asset.id, finalEtag: asset.final_etag, size: Number(asset.size), checksum: asset.checksum, mediaType: asset.media_type })
    const checksum = configChecksum(preset, config, algorithms())
    const { rows: [previous] } = await client.query<RunRow>('SELECT r.*,p.title AS project_title,a.display_name AS source_name FROM pipeline_runs r JOIN projects p ON p.id=r.project_id JOIN media_assets a ON a.id=r.source_asset_id WHERE r.owner_id=$1 AND r.idempotency_key=$2', [ownerId, idempotencyKey])
    if (previous) {
      if (previous.project_id !== projectId || previous.source_asset_id !== assetId || previous.preset !== preset || JSON.stringify(cleanConfig(previous.input_config)) !== JSON.stringify(config)) throw new PipelineError(409, 'IDEMPOTENCY_CONFLICT')
      return { run: dto(previous, await stages(client, previous.id), getPipelineConfig()), replayed: true }
    }
    const { rows: [capacity] } = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM pipeline_runs WHERE state IN ('queued','running','cancelling')")
    if (Number(capacity.count) >= getPipelineConfig().maxQueuedRuns) throw new PipelineError(503, 'PIPELINE_QUEUE_FULL')
    const { rows: [version] } = await client.query<{ id: string }>('INSERT INTO pipeline_config_versions(preset,version,definition_checksum,definition,algorithms) VALUES($1,$2,$3,$4,$5) ON CONFLICT(preset,version,definition_checksum) DO UPDATE SET definition=EXCLUDED.definition RETURNING id', [preset, definition.version, definitionChecksum(definition), json(definition), json(ALGORITHM_VERSIONS)])
    const required = definition.stages.filter((stage) => stage.required).map((stage) => stage.kind)
    const optional = definition.stages.filter((stage) => !stage.required).map((stage) => stage.kind)
    const { rows: [run] } = await client.query<RunRow>("INSERT INTO pipeline_runs(owner_id,project_id,source_asset_id,pipeline_type,pipeline_version,preset,preset_version,config_version_id,input_config,source_fingerprint,required_stages,optional_stages,idempotency_key) VALUES($1,$2,$3,'movie_analysis',1,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *", [ownerId, projectId, assetId, preset, definition.version, version.id, json(config), fingerprint, json(required), json(optional), idempotencyKey])
    const ids: Record<string, string> = {}
    for (const [ordinal, stage] of definition.stages.entries()) {
      const initial = stage.kind === 'source_validation' ? 'completed' : 'pending'
      const { rows: [created] } = await client.query<{ id: string }>('INSERT INTO pipeline_stages(run_id,stage_key,kind,ordinal,required,weight,job_type,state,progress,indeterminate,started_at,completed_at,duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id', [run.id, stage.kind, stage.kind, ordinal, stage.required, stage.weight, stage.jobType, initial, initial === 'completed' ? 100 : null, stage.jobType === null && stage.kind !== 'source_validation', stage.kind === 'source_validation' ? new Date() : null, stage.kind === 'source_validation' ? new Date() : null, stage.kind === 'source_validation' ? 0 : null])
      ids[stage.kind] = created.id
    }
    for (const stage of definition.stages) for (const dependency of stage.dependsOn) if (ids[dependency]) await client.query('INSERT INTO pipeline_stage_dependencies(stage_id,depends_on_stage_id) VALUES($1,$2)', [ids[stage.kind], ids[dependency]])
    await event(client, run.id, null, 'created', { preset, presetVersion: definition.version })
    const reuse = await reusableRun(client, ownerId, projectId, assetId, fingerprint, checksum, preset)
    if (reuse) {
      const { rows: [manifest] } = await client.query<{ id: string }>('INSERT INTO pipeline_manifests(run_id,schema_version,manifest) VALUES($1,$2,$3) RETURNING id', [run.id, 2, json({ ...reuse.manifest, runId: run.id, generatedAt: new Date().toISOString() })])
      await client.query("UPDATE pipeline_stages SET state='completed',progress=100,completed_at=now(),started_at=now(),duration_ms=0 WHERE run_id=$1 AND state='pending' AND kind<>'manifest_assembly' AND kind<>'readiness_validation'", [run.id])
      await client.query("UPDATE pipeline_stages SET state='ready' WHERE run_id=$1 AND state='pending'", [run.id])
      await client.query("UPDATE pipeline_runs SET state='completed',progress=100,started_at=now(),completed_at=now(),output_manifest_ref=$2,reused_from_run_id=$3 WHERE id=$1", [run.id, manifest.id, reuse.run.id])
      await event(client, run.id, null, 'reconciled', { reusedFromRunId: reuse.run.id, artifacts: reuse.manifest.artifacts.length })
      return { run: dto(await ownedRun(client, ownerId, run.id), await stages(client, run.id), getPipelineConfig()), replayed: false }
    }
    return { run: dto(run, await stages(client, run.id), getPipelineConfig()), replayed: false }
  })
  return { ...result, replayed: result.replayed, reused: result.run.reusedFromRunId !== null }
}

export async function getPipeline(ownerId: string, runId: string): Promise<PipelineDetailDto> {
  return pipelineTransaction(async (client) => { const run = await ownedRun(client, ownerId, runId); const rows = await stages(client, run.id); return { ...dto(run, rows, getPipelineConfig()), stages: rows.map(stageDto) } })
}

export async function listPipelines(ownerId: string, projectId: string | null, page: number, pageSize: number, state: 'active' | 'terminal' | 'all') {
  return pipelineTransaction(async (client) => {
    if (projectId) { const { rowCount } = await client.query('SELECT id FROM projects WHERE id=$1 AND owner_id=$2', [projectId, ownerId]); if (!rowCount) throw new PipelineError(404, 'PROJECT_NOT_FOUND') }
    const stateClause = state === 'active' ? " AND r.state IN ('queued','running','cancelling')" : state === 'terminal' ? " AND r.state IN ('cancelled','completed','completed_with_warnings','failed')" : ''
    const projectClause = projectId ? ' AND r.project_id=$2' : ''
    const params: unknown[] = projectId ? [ownerId, projectId] : [ownerId]
    const limit = params.length + 1
    const { rows } = await client.query<RunRow>(`SELECT r.*,p.title AS project_title,a.display_name AS source_name FROM pipeline_runs r JOIN projects p ON p.id=r.project_id JOIN media_assets a ON a.id=r.source_asset_id WHERE r.owner_id=$1${projectClause}${stateClause} ORDER BY r.created_at DESC,r.id DESC LIMIT $${limit} OFFSET $${limit + 1}`, [...params, pageSize, (page - 1) * pageSize])
    const { rows: [total] } = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM pipeline_runs r WHERE r.owner_id=$1${projectClause}${stateClause}`, params)
    const config = getPipelineConfig()
    const runs: PipelineRunDto[] = []
    for (const run of rows) runs.push(dto(run, await stages(client, run.id), config))
    return { runs, total: Number(total.count), page, pageSize, concurrency: config.heavyConcurrency }
  })
}

export async function getPipelineHistory(ownerId: string, runId: string) {
  return pipelineTransaction(async (client) => {
    await ownedRun(client, ownerId, runId)
    const { rows } = await client.query<{ id: string; event_type: string; detail: Record<string, unknown> | null; created_at: Date; stage_key: string | null }>('SELECT e.id,e.event_type,e.detail,e.created_at,s.stage_key FROM pipeline_events e LEFT JOIN pipeline_stages s ON s.id=e.stage_id WHERE e.run_id=$1 ORDER BY e.id', [runId])
    return { runId, events: rows.map((row) => ({ id: Number(row.id), runId, stageKey: row.stage_key, type: row.event_type, detail: row.detail, createdAt: row.created_at.toISOString() })) }
  })
}

export async function getPipelineManifest(ownerId: string, runId: string) {
  return pipelineTransaction(async (client) => {
    const run = await ownedRun(client, ownerId, runId)
    const { rows: [row] } = await client.query<{ manifest: AnalysisManifest }>('SELECT manifest FROM pipeline_manifests WHERE run_id=$1', [runId])
    return { run: dto(run, await stages(client, run.id), getPipelineConfig()), manifest: row?.manifest ?? null }
  })
}

/** Cancel queued stages immediately, then request cancellation of the running processing job. */
export async function cancelPipeline(ownerId: string, runId: string) {
  const { state, jobIds } = await pipelineTransaction(async (client) => {
    const run = await ownedRun(client, ownerId, runId, true)
    if (terminalRun(run.state)) throw new PipelineError(409, 'PIPELINE_NOT_CANCELLABLE')
    assertRunTransition(run.state, run.state === 'queued' ? 'cancelled' : 'cancelling')
    const rows = await stages(client, run.id)
    const ids = rows.filter((row) => row.job_id && ['queued', 'running'].includes(row.state)).map((row) => row.job_id!)
    if (run.state === 'queued') {
      await client.query("UPDATE pipeline_stages SET state='cancelled',completed_at=now(),updated_at=now() WHERE run_id=$1 AND state IN ('pending','ready','queued')", [runId])
      await client.query("UPDATE pipeline_runs SET state='cancelled',cancel_requested_at=now(),completed_at=now() WHERE id=$1", [runId])
      await event(client, runId, null, 'cancelled')
    } else {
      await client.query("UPDATE pipeline_stages SET state='cancelled',completed_at=now(),updated_at=now() WHERE run_id=$1 AND state IN ('pending','ready')", [runId])
      await client.query("UPDATE pipeline_runs SET state='cancelling',cancel_requested_at=now() WHERE id=$1", [runId])
      await event(client, runId, null, 'cancel_requested')
    }
    return { state: run.state, jobIds: ids }
  })
  for (const jobId of jobIds) await cancelJob(ownerId, jobId).catch(() => undefined)
  return getPipeline(ownerId, runId).then((detail) => ({ run: detail, cancelledQueued: state === 'queued' }))
}

async function requeue(ownerId: string, runId: string, selected: StageKind[] | undefined, allowCancelled: boolean) {
  return pipelineTransaction(async (client) => {
    const run = await ownedRun(client, ownerId, runId, true)
    const resumable = run.state === 'failed' || (allowCancelled && run.state === 'cancelled')
    if (!resumable) throw new PipelineError(409, 'PIPELINE_NOT_RETRYABLE')
    const rows = await stages(client, run.id)
    const eligible = rows.filter((row) => (row.state === 'failed' || (allowCancelled && row.state === 'cancelled')) && (!selected?.length || selected.includes(row.kind)))
    if (!eligible.length) throw new PipelineError(409, 'PIPELINE_NO_ELIGIBLE_STAGES')
    assertRunTransition(run.state, 'running')
    await client.query("UPDATE pipeline_runs SET state='running',failure_code=NULL,failure_retryable=false,cancel_requested_at=NULL,completed_at=NULL WHERE id=$1", [runId])
    // Only the eligible stages are reset; completed artifacts and their reservations are retained.
    for (const row of eligible) {
      // Retry and resume both return the stage to `ready`, which is where the scheduler admits it.
      assertStageTransition(row.state === 'cancelled' ? 'ready' : row.state, 'ready')
      await client.query("UPDATE pipeline_stages SET state='ready',error_code=NULL,retryable=false,progress=0,job_id=NULL,completed_at=NULL,started_at=NULL,indeterminate=false,job_generation=job_generation+1,updated_at=now() WHERE id=$1", [row.id])
      await event(client, runId, row.id, 'retry_requested', { stage: row.kind })
    }
    const updated = await ownedRun(client, ownerId, runId), updatedStages = await stages(client, runId)
    return { run: { ...dto(updated, updatedStages, getPipelineConfig()), stages: updatedStages.map(stageDto) }, retried: eligible.map((row) => row.kind) }
  })
}
export async function retryPipeline(ownerId: string, runId: string, selected?: StageKind[]) { return requeue(ownerId, runId, selected, false) }
export async function resumePipeline(ownerId: string, runId: string) { return requeue(ownerId, runId, undefined, true) }

async function assembleManifest(client: PoolClient, run: RunRow, rows: StageRow[]): Promise<AnalysisManifest> {
  const byKind = new Map(rows.filter((row) => row.job_id).map((row) => [row.kind, row.job_id!]))
  const probeId = byKind.get('media_probe')
  let probe: ProbeMetadata | null = null
  if (probeId) { const { rows: [job] } = await client.query<{ output_metadata: { probe?: ProbeMetadata } | null }>('SELECT output_metadata FROM processing_jobs WHERE id=$1', [probeId]); probe = job?.output_metadata?.probe ?? null }
  if (!probe?.duration) throw new PipelineError(409, 'PIPELINE_PROBE_MISSING')
  const { rows: [asset] } = await client.query<{ size: string }>('SELECT size FROM media_assets WHERE id=$1', [run.source_asset_id])
  const durationUs = Math.round(probe.duration * 1e6)
  const manifest: AnalysisManifest = {
    version: 2, kind: 'media_analysis', runId: run.id, preset: run.preset, presetVersion: run.preset_version, generatedAt: new Date().toISOString(),
    source: { assetId: run.source_asset_id, container: probe.format, durationUs, fingerprint: run.source_fingerprint, videoCodec: probe.videoCodec, audioCodec: probe.audioCodec, width: probe.width, height: probe.height, frameRate: probe.frameRate, rotation: probe.rotation, streams: probe.streams, selectedAudioStreamIndex: null, selectedAudioStartUs: null, sizeBytes: Number(asset.size) },
    config: cleanConfig(run.input_config), artifacts: [], integrity: { algorithm: 'md5-base64', verified: true, artifacts: [] },
    availability: { requiredComplete: true, missingOptional: [], warnings: [] },
    versions: { manifest: 2, pipeline: run.pipeline_version, preset: run.preset_version, algorithms: { ...ALGORITHM_VERSIONS } },
    readiness: readinessReport({ durationUs, scenes: false, frames: false, audio: false, waveform: false, proxy: false }), partial: false,
  }
  for (const row of rows) {
    if (!row.job_id || !['completed', 'skipped'].includes(row.state)) continue
    const { rows: artifacts } = await client.query<{ id: string; kind: AnalysisManifest['artifacts'][number]['kind']; ordinal: number; mime_type: 'image/jpeg' | 'audio/wav' | 'video/mp4' | 'application/json'; size_bytes: string; checksum: string; metadata: Record<string, unknown> }>("SELECT id,kind,ordinal,mime_type,size_bytes,checksum,metadata FROM processing_generated_artifacts WHERE job_id=$1 AND status='ready' ORDER BY ordinal,id", [row.job_id])
    for (const artifact of artifacts) {
      const ref: AnalysisManifest['artifacts'][number] = { id: artifact.id, kind: artifact.kind, ordinal: artifact.ordinal, mimeType: artifact.mime_type, size: Number(artifact.size_bytes), checksum: artifact.checksum, stageKey: row.stage_key, metadata: artifact.metadata }
      manifest.artifacts.push(ref)
      manifest.integrity.artifacts.push({ id: ref.id, checksum: ref.checksum, size: ref.size, sizeVerified: true })
      if (row.kind === 'audio_extraction') {
        const streamIndex = Number(artifact.metadata.selectedAudioStreamIndex)
        manifest.audio = { artifactId: ref.id, sampleRate: 16000, channels: 1, durationUs: Number(artifact.metadata.durationUs), streamIndex }
        manifest.source.selectedAudioStreamIndex = streamIndex
        manifest.source.selectedAudioStartUs = typeof artifact.metadata.sourceStartUs === 'number' ? artifact.metadata.sourceStartUs : null
      }
      if (row.kind === 'proxy_generation') {
        const proxyDurationUs = Number(artifact.metadata.durationUs)
        manifest.proxy = { artifactId: ref.id, width: Number(artifact.metadata.width), height: Number(artifact.metadata.height), frameRate: Number(artifact.metadata.frameRate) || null, durationUs: proxyDurationUs, audioCodec: typeof artifact.metadata.audioCodec === 'string' ? artifact.metadata.audioCodec : null, timeline: { mapping: 'linear', speedFactor: 1, sourceStartUs: 0, sourceDurationUs: durationUs } }
      }
    }
    if (!row.job_id) continue
    const { rows: [analysis] } = await client.query<{ manifest: ProcessingManifest }>('SELECT manifest FROM processing_analyses WHERE job_id=$1', [row.job_id])
    if (!analysis?.manifest) continue
    if (analysis.manifest.scenes && row.kind === 'scene_detection') manifest.scenes = analysis.manifest.scenes
    if (analysis.manifest.frames && row.kind === 'keyframe_extraction') manifest.frames = analysis.manifest.frames
    if (analysis.manifest.frames && row.kind === 'scene_thumbnails') manifest.sceneThumbnails = analysis.manifest.frames.map((frame) => ({ timeUs: frame.timeUs, artifactId: frame.artifactId, sceneId: frame.sceneId }))
    if (analysis.manifest.frames && row.kind === 'thumbnail_generation') manifest.thumbnails = analysis.manifest.frames.map((frame) => ({ timeUs: frame.timeUs, artifactId: frame.artifactId }))
    if (analysis.manifest.waveform && row.kind === 'waveform_generation') manifest.waveform = { sampleRate: 16000, samplesPerBucket: 1600, peaks: analysis.manifest.waveform.peaks }
  }
  for (const row of rows) if (!row.required && !['completed', 'skipped'].includes(row.state)) manifest.availability.missingOptional.push(row.kind)
  const skippedRequired = rows.some((row) => row.required && row.state === 'skipped')
  // A required stage that was skipped (for example audio on silent video) or an optional stage that
  // failed makes the manifest partial. A skipped optional stage is explicitly listed as missing.
  for (const row of rows) if (!row.required && row.state === 'skipped') manifest.availability.missingOptional.push(row.kind)
  if (skippedRequired || manifest.availability.missingOptional.length) { manifest.partial = true; manifest.availability.requiredComplete = false }
  manifest.readiness = readinessReport({ durationUs, scenes: Boolean(manifest.scenes?.length), frames: Boolean(manifest.frames?.length), audio: Boolean(manifest.audio), waveform: Boolean(manifest.waveform), proxy: Boolean(manifest.proxy) })
  const parsed = analysisManifestSchema.safeParse(manifest)
  if (!parsed.success) throw new PipelineError(500, 'PIPELINE_MANIFEST_INVALID')
  const { rows: [stored] } = await client.query<{ id: string }>('INSERT INTO pipeline_manifests(run_id,schema_version,manifest) VALUES($1,2,$2) ON CONFLICT(run_id) DO UPDATE SET manifest=EXCLUDED.manifest RETURNING id', [run.id, json(parsed.data)])
  await client.query('UPDATE pipeline_runs SET output_manifest_ref=$2 WHERE id=$1', [run.id, stored.id])
  return parsed.data
}

interface Scheduled { run: RunRow; stage: StageRow; type: ProcessingType; input: ProcessingInput; reuseAudioArtifactId: string | null }

/** Durable, dependency-aware scheduler. PostgreSQL is the source of truth; Redis only delivers. */
export async function reconcilePipelines(config: PipelineConfig = getPipelineConfig(), existing?: ProcessingQueue): Promise<number> {
  // The worker passes its long-lived queue so scheduling never churns Redis connections. A caller
  // without one (a test or a one-off tick) gets a lazily created queue that it owns and closes.
  let queue = existing ?? null
  const owned = !existing
  try {
    const { rows: runs } = await pool.query<{ id: string }>("SELECT id FROM pipeline_runs WHERE state IN ('queued','running','cancelling') ORDER BY created_at,id LIMIT $1", [config.maxQueuedRuns])
    if (!runs.length) return 0
    queue ??= createProcessingQueue(config.processing)
    for (const { id } of runs) {
      try { await reconcilePipeline(id, config, queue) } catch (error) {
        const failure = failOf(error)
        // A retryable fault (Redis unreachable, lock contention, storage hiccup) must never fail the
        // run: the durable rows are intact and the next tick re-derives the same plan.
        if (!failure.retryable) await pool.query("UPDATE pipeline_runs SET state='failed',failure_code=$2,failure_retryable=false,completed_at=now() WHERE id=$1 AND state IN ('queued','running')", [id, failure.code]).catch(() => undefined)
      }
    }
    return runs.length
  } finally {
    // Redis may be unreachable. BullMQ close waits for a connection that can never become ready;
    // the scheduler must return to PostgreSQL reconciliation instead of hanging the worker tick.
    if (owned) await Promise.race([queue?.close().catch(() => undefined) ?? Promise.resolve(), new Promise<void>((resolve) => setTimeout(resolve, 1000))])
  }
}

async function reconcilePipeline(runId: string, config: PipelineConfig, queue: ProcessingQueue) {
  const scheduled: Scheduled[] = []
  await pipelineTransaction(async (client) => {
    const { rows: [run] } = await client.query<RunRow>('SELECT * FROM pipeline_runs WHERE id=$1 FOR UPDATE', [runId])
    if (!run || terminalRun(run.state)) return
    let rows = await stages(client, run.id)
    // Mirror observable job outcomes first: cancellation must be able to see that an active stage
    // job has already reached a terminal state, otherwise the run could never finish cancelling.
    const jobs = new Map<string, { status: string; progress: number; error_code: string | null; retryable: boolean }>()
    for (const row of rows.filter((value) => value.job_id && ['queued', 'running'].includes(value.state))) {
      const { rows: [job] } = await client.query<{ status: string; progress: number; error_code: string | null; retryable: boolean }>('SELECT status,progress,error_code,retryable FROM processing_jobs WHERE id=$1', [row.job_id])
      if (!job) continue
      jobs.set(row.id, job)
      const next: PipelineStageState | null = job.status === 'completed' ? 'completed' : job.status === 'failed' ? 'failed' : job.status === 'cancelled' ? 'cancelled' : job.status === 'running' ? 'running' : null
      if (!next || next === row.state) continue
      assertStageTransition(row.state, next)
      await client.query("UPDATE pipeline_stages SET state=$2,progress=$3,error_code=$4,retryable=$5,started_at=coalesce(started_at,now()),completed_at=CASE WHEN $6 THEN now() ELSE NULL END,duration_ms=CASE WHEN $6 THEN floor(extract(epoch from (now()-coalesce(started_at,now())))*1000) ELSE NULL END,indeterminate=CASE WHEN $2='running' THEN indeterminate ELSE false END,updated_at=now() WHERE id=$1", [row.id, next, job.status === 'completed' ? 100 : job.progress, job.error_code, job.retryable, terminalStage(next)])
      await event(client, run.id, row.id, next === 'completed' ? 'stage_completed' : next === 'failed' ? 'stage_failed' : next === 'cancelled' ? 'stage_cancelled' : 'stage_started', job.error_code ? { code: job.error_code } : null)
    }
    rows = await stages(client, run.id)
    if (run.state === 'cancelling') {
      const active = rows.filter((row) => row.job_id && ['queued', 'running'].includes(row.state))
      if (active.length) { await client.query("UPDATE pipeline_runs SET progress=$2 WHERE id=$1", [run.id, runProgress(rows, config).progress]); return }
      await client.query("UPDATE pipeline_stages SET state='cancelled',completed_at=now(),updated_at=now() WHERE run_id=$1 AND state NOT IN ('completed','skipped','cancelled')", [run.id])
      await client.query("UPDATE pipeline_runs SET state='cancelled',completed_at=now(),current_stage=NULL WHERE id=$1", [run.id])
      await event(client, run.id, null, 'cancelled')
      return
    }
    const state = new Map(rows.map((row) => [row.stage_key, row.state]))
    // The audio condition can only be decided from verified probe metadata, which does not exist
    // until `media_probe` completes. Before that it is `null` (undecided), never `false`.
    const audioCondition = await (async (): Promise<boolean | null> => {
      const conditional = rows.some((row) => PRESETS[run.preset].stages.find((stage) => stage.kind === row.kind)?.condition === 'audio_present')
      if (!conditional) return false
      if (state.get('media_probe') !== 'completed') return null
      const { rows: [asset] } = await client.query<{ codec_metadata: Record<string, unknown> | null }>('SELECT codec_metadata FROM media_assets WHERE id=$1', [run.source_asset_id])
      return Boolean((asset?.codec_metadata?.probe as ProbeMetadata | undefined)?.audioCodec)
    })()
    // A stage left `queued` without a job row is a crashed admission, not live work: return it to
    // `ready` so the next admission attempt is a clean, idempotent retry.
    await client.query("UPDATE pipeline_stages SET state='ready',progress=0,updated_at=now() WHERE run_id=$1 AND state='queued' AND job_id IS NULL", [run.id])
    // processing_jobs permits one active job per owner by design. Count only stages that really own
    // a job, so a stage can never be marked queued before its job row exists.
    let slots = rows.filter((row) => row.job_id !== null && (row.state === 'queued' || row.state === 'running')).length
    for (const row of rows) {
      if (row.state !== 'pending' && row.state !== 'ready') continue
      const definition = PRESETS[run.preset].stages.find((stage) => stage.kind === row.kind)
      if (!definition) throw new PipelineError(500, 'PIPELINE_STAGE_UNKNOWN')
      const dependencies = row.depends_on.map((key) => state.get(key))
      if (dependencies.some((value) => value === 'cancelled')) {
        await client.query("UPDATE pipeline_stages SET state='cancelled',completed_at=now(),updated_at=now() WHERE id=$1", [row.id]); state.set(row.stage_key, 'cancelled')
        await event(client, run.id, row.id, 'stage_cancelled', { reason: 'UPSTREAM_CANCELLED' }); continue
      }
      if (definition.condition === 'audio_present' && audioCondition === false) {
        await client.query("UPDATE pipeline_stages SET state='skipped',progress=100,completed_at=now(),updated_at=now() WHERE id=$1", [row.id]); state.set(row.stage_key, 'skipped')
        await event(client, run.id, row.id, 'stage_skipped', { code: 'NO_AUDIO_STREAM' }); continue
      }
      if (definition.condition === 'audio_present' && audioCondition === null) continue
      if (dependencies.some((value) => value !== 'completed' && value !== 'skipped')) continue
      if (row.state === 'pending') {
        await client.query("UPDATE pipeline_stages SET state='ready',updated_at=now() WHERE id=$1", [row.id]); state.set(row.stage_key, 'ready')
        await event(client, run.id, row.id, 'stage_ready'); row.state = 'ready'
      }
      if (!definition.jobType) {
        await client.query("UPDATE pipeline_stages SET state='completed',progress=100,started_at=coalesce(started_at,now()),completed_at=now(),duration_ms=0,updated_at=now() WHERE id=$1", [row.id]); state.set(row.stage_key, 'completed')
        await event(client, run.id, row.id, row.kind === 'manifest_assembly' ? 'manifest_assembled' : 'stage_completed'); continue
      }
      if (slots > 0) continue
      // Admission happens outside this transaction so the stage row is only marked `queued` in the
      // same statement that records a real job id. One stage per run per tick keeps the existing
      // one-active-job-per-owner invariant without blocking the whole queue.
      const reuseAudioArtifactId = row.kind === 'waveform_generation' ? rows.find((candidate) => candidate.kind === 'audio_extraction' && candidate.state === 'completed')?.job_id ?? null : null
      scheduled.push({ run, stage: row, type: definition.jobType, input: stageInput(row.kind, cleanConfig(run.input_config), { durationUs: undefined, sceneCount: undefined }), reuseAudioArtifactId })
      slots += 1
    }
    rows = await stages(client, run.id)
    const failed = rows.find((row) => row.state === 'failed' && row.required)
    const next = runProgress(rows, config)
    if (failed) {
      await client.query("UPDATE pipeline_runs SET state='failed',progress=$2,current_stage=$3,failure_code=$4,failure_retryable=$5,completed_at=now() WHERE id=$1", [run.id, next.progress, failed.stage_key, failed.error_code, failed.retryable])
      await event(client, run.id, failed.id, 'failed', { code: failed.error_code }); return
    }
    const outstanding = rows.some((row) => !terminalStage(row.state))
    if (!outstanding) {
      if (!run.output_manifest_ref) await assembleManifest(client, run, rows)
      const warnings = rows.some((row) => (row.state === 'skipped') || (!row.required && row.state === 'failed'))
      const final = warnings ? 'completed_with_warnings' : 'completed'
      await client.query('UPDATE pipeline_runs SET state=$2,progress=100,current_stage=NULL,completed_at=now() WHERE id=$1', [run.id, final])
      await event(client, run.id, null, final)
      return
    }
    await client.query("UPDATE pipeline_runs SET state=CASE WHEN state='queued' THEN 'running' ELSE state END,progress=$2,current_stage=$3,started_at=coalesce(started_at,now()) WHERE id=$1", [run.id, next.progress, rows.find((row) => ['running', 'queued', 'ready'].includes(row.state))?.stage_key ?? null])
  })
  for (const item of scheduled) {
    // The idempotency key is deterministic per run/stage/generation, so a crashed or repeated
    // admission replays the same processing job instead of creating a duplicate.
    const key = pipelineJobKey(item.run.id, item.stage.stage_key, item.stage.job_generation)
    try {
      const created = await createJob(item.run.owner_id, item.run.project_id, item.run.source_asset_id, key, item.type, item.input, item.reuseAudioArtifactId ?? undefined)
      const { rowCount } = await pool.query("UPDATE pipeline_stages SET state='queued',job_id=$2,started_at=NULL,indeterminate=false,updated_at=now() WHERE id=$1 AND state='ready'", [item.stage.id, created.job.id])
      if (rowCount) await pool.query("INSERT INTO pipeline_events(run_id,stage_id,event_type) VALUES($1,$2,'stage_queued')", [item.run.id, item.stage.id])
    } catch (error) {
      const failure = failOf(error)
      await pool.query("UPDATE pipeline_stages SET state='failed',error_code=$2,retryable=$3,completed_at=now(),updated_at=now() WHERE id=$1 AND state='ready'", [item.stage.id, failure.code, failure.retryable])
    }
  }
  // Dispatch is the only Redis-dependent step. Bound it: if Redis is unreachable, BullMQ commands
  // can wait indefinitely, and the durable outbox row is exactly what lets a later tick retry.
  // Scheduling itself must never be blocked by a queue outage.
  await Promise.race([
    dispatchOutbox(queue, config.processing),
    new Promise<void>((resolve) => { const timer = setTimeout(resolve, config.processing.reconcileMs); timer.unref() }),
  ])
}
