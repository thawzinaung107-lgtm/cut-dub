import type { PoolClient } from 'pg'
import { pool } from '../../db/client.js'
import { compositionSchema, type CompositionDocument, type RenderJob } from '../../shared/composition.js'
import { ownedVoice, selectedVoiceVersion, artifactById } from '../voice/service.js'
import { getObjectStorage } from '../storage/index.js'

export class RenderError extends Error { constructor(public status: number, public code: string) { super(code) } }
export interface PinnedAsset { id: string; key: string; etag: string; size: number; checksum: string; mime: string }
export interface RenderSnapshot { document: CompositionDocument; assets: PinnedAsset[] }
export interface RenderRow { id: string; owner_id: string; project_id: string; revision: number; snapshot: RenderSnapshot; state: RenderJob['state']; progress: number; error_code: string | null; attempt_count: number; generation: number; lease_token: string | null; cancel_requested_at: Date | null; object_key: string | null; manifest: Record<string, unknown> | null; created_at: Date; completed_at: Date | null }
export async function renderTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try { await c.query('BEGIN'); const value = await fn(c); await c.query('COMMIT'); return value } catch (error) { await c.query('ROLLBACK'); throw error } finally { c.release() }
}
export async function ownedProject(c: PoolClient, owner: string, project: string) {
  if (!(await c.query('SELECT id FROM projects WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE', [project, owner])).rowCount) throw new RenderError(404, 'RENDER_NOT_FOUND')
}
export async function pinComposition(c: PoolClient, owner: string, project: string, document: CompositionDocument): Promise<RenderSnapshot> {
  const assets: PinnedAsset[] = []
  for (const id of new Set(document.clips.map(x => x.assetId))) {
    const { rows: [a] } = await c.query(`SELECT a.* FROM media_assets a JOIN project_media p ON p.asset_id=a.id WHERE p.project_id=$1 AND a.id=$2 AND a.owner_id=$3 AND a.deleted_at IS NULL AND a.upload_status='complete' AND a.media_type='video'`, [project, id, owner])
    if (!a || !a.final_etag || !a.duration || !a.verified_mime || a.validation_status === 'rejected') throw new RenderError(409, 'RENDER_SOURCE_UNREADY')
    for (const clip of document.clips.filter(x => x.assetId === id)) if ((clip.sourceStartFrame + clip.durationInFrames) / document.fps > Number(a.duration) + .001) throw new RenderError(409, 'RENDER_CLIP_OVERFLOW')
    assets.push({ id, key: a.final_key, etag: a.final_etag, checksum: a.checksum, size: Number(a.size), mime: a.verified_mime })
  }
  if (document.voice) {
    try {
      const r = await ownedVoice(c, owner, document.voice.runId)
      if (r.project_id !== project) throw new RenderError(404, 'RENDER_NOT_FOUND')
      const v = await selectedVoiceVersion(c, r, document.voice.version), a = await artifactById(c, v.combined_artifact_id)
      if (Number(v.total_duration_us) > document.durationInFrames / document.fps * 1e6 + 33334) throw new RenderError(409, 'RENDER_VOICE_OVERFLOW')
      assets.push({ id: `voice:${r.id}:${v.version}`, key: a.key, etag: a.etag, size: a.size, checksum: a.checksum, mime: a.mime })
    } catch (error) { if (error instanceof RenderError) throw error; throw new RenderError(409, 'RENDER_VOICE_UNREADY') }
  }
  return { document, assets }
}
export async function saveComposition(owner: string, project: string, expected: number, input: unknown) {
  const parsed = compositionSchema.safeParse(input)
  if (!parsed.success) throw new RenderError(400, 'INVALID_COMPOSITION')
  return renderTx(async c => {
    await ownedProject(c, owner, project)
    const { rows: [last] } = await c.query('SELECT revision FROM composition_revisions WHERE project_id=$1 ORDER BY revision DESC LIMIT 1', [project])
    if ((last?.revision ?? 0) !== expected) throw new RenderError(409, 'COMPOSITION_CONFLICT')
    const snapshot = await pinComposition(c, owner, project, parsed.data)
    const { rows: [r] } = await c.query('INSERT INTO composition_revisions(project_id,revision,document,snapshot) VALUES($1,$2,$3,$4) RETURNING *', [project, expected + 1, JSON.stringify(parsed.data), JSON.stringify(snapshot)])
    return { revision: r.revision as number, document: parsed.data, createdAt: r.created_at.toISOString() as string }
  })
}
export async function getComposition(owner: string, project: string, revision?: number) {
  return renderTx(async c => {
    await ownedProject(c, owner, project)
    const { rows: [r] } = await c.query('SELECT * FROM composition_revisions WHERE project_id=$1 AND ($2::int IS NULL OR revision=$2) ORDER BY revision DESC LIMIT 1', [project, revision ?? null])
    return r ? { revision: r.revision, document: compositionSchema.parse(r.document), createdAt: r.created_at.toISOString() } : null
  })
}
export function renderDto(r: RenderRow): RenderJob { return { id: r.id, projectId: r.project_id, revision: r.revision, state: r.state, progress: r.progress, error: r.error_code, attemptCount: r.attempt_count, createdAt: r.created_at.toISOString(), completedAt: r.completed_at?.toISOString() ?? null, manifest: r.manifest } }
export async function ownedRender(c: PoolClient, owner: string, id: string) {
  const { rows: [r] } = await c.query<RenderRow>('SELECT * FROM render_jobs WHERE id=$1 AND owner_id=$2 FOR UPDATE', [id, owner])
  if (!r) throw new RenderError(404, 'RENDER_NOT_FOUND')
  await ownedProject(c, owner, r.project_id)
  return r
}
export async function scheduleRender(c: PoolClient, id: string) { await c.query('INSERT INTO render_outbox(job_id,generation) SELECT id,generation FROM render_jobs WHERE id=$1 ON CONFLICT(job_id) DO UPDATE SET generation=EXCLUDED.generation,published_at=NULL', [id]) }
export async function createRender(owner: string, project: string, revision: number) {
  return renderTx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner])
    await ownedProject(c, owner, project)
    const prior = (await c.query<RenderRow>('SELECT * FROM render_jobs WHERE project_id=$1 AND revision=$2', [project, revision])).rows[0]
    if (prior) return renderDto(prior)
    const { rows: [v] } = await c.query('SELECT document,snapshot FROM composition_revisions WHERE project_id=$1 AND revision=$2', [project, revision])
    if (!v) throw new RenderError(404, 'RENDER_NOT_FOUND')
    if ((await c.query("SELECT 1 FROM render_jobs WHERE owner_id=$1 AND state IN ('queued','rendering')", [owner])).rowCount) throw new RenderError(409, 'RENDER_BUSY')
    await pinComposition(c, owner, project, compositionSchema.parse(v.document))
    if (!v.snapshot) throw new RenderError(409, 'COMPOSITION_RESAVE_REQUIRED')
    const snapshot = v.snapshot as RenderSnapshot
    const { rows: [r] } = await c.query<RenderRow>('INSERT INTO render_jobs(project_id,owner_id,revision,snapshot) VALUES($1,$2,$3,$4) RETURNING *', [project, owner, revision, JSON.stringify(snapshot)])
    await scheduleRender(c, r.id)
    await c.query("INSERT INTO render_events(job_id,event_type) VALUES($1,'created')", [r.id])
    return renderDto(r)
  })
}
export async function listRenders(owner: string, project: string) { return renderTx(async c => { await ownedProject(c, owner, project); return (await c.query<RenderRow>('SELECT * FROM render_jobs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50', [project])).rows.map(renderDto) }) }
export async function getRender(owner: string, id: string) { return renderTx(async c => renderDto(await ownedRender(c, owner, id))) }
export async function mutateRender(owner: string, id: string, action: 'cancel' | 'retry') {
  return renderTx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner])
    const r = await ownedRender(c, owner, id)
    if (action === 'cancel' && ['queued', 'rendering'].includes(r.state)) {
      await c.query("UPDATE render_jobs SET cancel_requested_at=now(),state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END,completed_at=CASE WHEN state='queued' THEN now() ELSE completed_at END WHERE id=$1", [id])
      await c.query('DELETE FROM render_outbox WHERE job_id=$1', [id])
    } else if (action === 'retry') {
      if (!['failed','cancelled'].includes(r.state) || r.attempt_count >= 3) throw new RenderError(409, 'RENDER_NOT_RETRYABLE')
      if ((await c.query("SELECT 1 FROM render_jobs WHERE owner_id=$1 AND id<>$2 AND state IN ('queued','rendering')", [owner,id])).rowCount) throw new RenderError(409, 'RENDER_BUSY')
      await pinComposition(c, owner, r.project_id, r.snapshot.document)
      await c.query("UPDATE render_jobs SET state='queued',generation=generation+1,progress=0,error_code=NULL,cancel_requested_at=NULL,completed_at=NULL WHERE id=$1", [id]); await scheduleRender(c, id)
    }
    return renderDto(await ownedRender(c, owner, id))
  })
}
export async function previewComposition(owner: string, project: string, revision?: number) {
  const v = await getComposition(owner, project, revision)
  if (!v) throw new RenderError(404, 'RENDER_NOT_FOUND')
  const snapshot = await renderTx(async c => {
    await ownedProject(c, owner, project)
    await pinComposition(c, owner, project, v.document)
    const { rows: [r] } = await c.query('SELECT snapshot FROM composition_revisions WHERE project_id=$1 AND revision=$2', [project,v.revision])
    if (!r?.snapshot) throw new RenderError(409, 'COMPOSITION_RESAVE_REQUIRED')
    return r.snapshot as RenderSnapshot
  }), storage = getObjectStorage()
  if (!storage) throw new RenderError(503, 'RENDER_STORAGE_UNAVAILABLE')
  const urls: Record<string, string> = {}; let expiresAt = Infinity
  for (const a of snapshot.assets) { const head = await storage.head(a.key); if (!head || head.etag !== a.etag || head.size !== a.size) throw new RenderError(409, 'RENDER_SOURCE_CHANGED'); const signed = await storage.signGet({ key: a.key, mimeType: a.mime, disposition: 'inline' }); urls[a.id] = signed.url; expiresAt = Math.min(expiresAt, Date.parse(signed.expiresAt)) }
  return { document: snapshot.document, urls, expiresAt: new Date(expiresAt).toISOString() }
}
export async function renderDownload(owner: string, id: string) {
  return renderTx(async c => { const r = await ownedRender(c, owner, id); if (r.state !== 'completed' || !r.object_key) throw new RenderError(409, 'RENDER_INCOMPLETE'); const storage = getObjectStorage(); if (!storage) throw new RenderError(503, 'RENDER_STORAGE_UNAVAILABLE'); return storage.signGet({ key: r.object_key, mimeType: 'video/mp4', disposition: 'attachment' }) })
}
