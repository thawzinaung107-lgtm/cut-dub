import { randomUUID } from 'node:crypto'
import { Queue, Worker } from 'bullmq'
import { pool } from '../../db/client.js'
import { getVoiceConfig, voiceRedisConnection } from '../voice/queue.js'
import { getMediaLimits, getObjectStorage } from '../storage/index.js'
import { renderTx, scheduleRender, type RenderRow } from './service.js'
import { renderVideo } from './engine.js'
import { cleanupRenderOutputs } from './cleanup.js'
export const RENDER_QUEUE = 'video-render'
const leaseMs = 60000
export async function processRender(payload: { id: string; generation: number }, engine = renderVideo, shutdown?: AbortSignal) {
  const token = randomUUID()
  const r = await renderTx(async c => {
    const { rows: [r] } = await c.query<RenderRow>("UPDATE render_jobs SET state='rendering',lease_token=$3,lease_expires_at=now()+interval '60 seconds',attempt_count=attempt_count+1 WHERE id=$1 AND generation=$2 AND state='queued' AND attempt_count<3 RETURNING *", [payload.id,payload.generation,token])
    if (!r) return null
    await c.query("INSERT INTO render_attempts(id,job_id,attempt_number,state) VALUES($1,$2,$3,'rendering')", [token,r.id,r.attempt_count])
    await c.query('INSERT INTO render_outputs(object_key,job_id,attempt_id,owner_id) VALUES($1,$2,$3,$4)', [`final/renders/${r.id}/${token}`,r.id,token,r.owner_id])
    await c.query("INSERT INTO render_events(job_id,event_type) VALUES($1,'started')",[r.id]); return r
  })
  if (!r) return
  const controller = new AbortController(), stop = () => controller.abort(), timeout = setTimeout(stop, 30 * 60 * 1000)
  shutdown?.addEventListener('abort', stop, { once: true }); if (shutdown?.aborted) stop()
  let pending: Promise<unknown> | undefined, latest = 0
  const heartbeat = setInterval(() => {
    if (pending) return
    pending = pool.query("UPDATE render_jobs SET lease_expires_at=now()+interval '60 seconds',progress=$3 WHERE id=$1 AND lease_token=$2 AND state='rendering' AND lease_expires_at>now() RETURNING cancel_requested_at", [r.id,token,latest]).then(({ rows }) => { if (!rows.length || rows[0].cancel_requested_at) stop() }).catch(stop).finally(() => { pending = undefined })
  }, 5000)
  let output: Awaited<ReturnType<typeof engine>> | undefined, committed = false
  try {
    output = await engine(r.snapshot, r.id, token, controller.signal, n => { latest = n })
    committed = await renderTx(async c => {
      const { rows: [live] } = await c.query<RenderRow>("SELECT * FROM render_jobs WHERE id=$1 AND lease_token=$2 AND state='rendering' AND lease_expires_at>now() FOR UPDATE", [r.id,token])
      if (!live || live.cancel_requested_at || controller.signal.aborted) return false
      const { rows: [project] } = await c.query('SELECT id FROM projects WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL', [r.project_id]); if (!project) throw new Error('Source project removed')
      await c.query('INSERT INTO media_accounts(owner_id,quota_bytes) VALUES($1,$2) ON CONFLICT DO NOTHING',[r.owner_id,getMediaLimits().quotaBytes])
      const { rows: [account] } = await c.query('SELECT * FROM media_accounts WHERE owner_id=$1 FOR UPDATE',[r.owner_id])
      const size = Number(output!.manifest.size); if (!Number.isSafeInteger(size) || size < 1 || output!.key !== `final/renders/${r.id}/${token}`) throw new Error('Invalid render artifact')
      if (Number(account.used_bytes)+Number(account.reserved_bytes)+size>Number(account.quota_bytes)) throw Object.assign(new Error('Render quota exceeded'), {code:'RENDER_QUOTA_EXCEEDED'})
      await c.query('UPDATE media_accounts SET used_bytes=used_bytes+$2 WHERE owner_id=$1',[r.owner_id,size])
      await c.query('UPDATE render_outputs SET size_bytes=$2,accounted=true WHERE object_key=$1',[output!.key,size])
      await c.query("UPDATE render_jobs SET state='completed',progress=100,object_key=$3,manifest=$4,completed_at=now(),lease_token=NULL,lease_expires_at=NULL WHERE id=$1 AND lease_token=$2",[r.id,token,output!.key,JSON.stringify(output!.manifest)])
      await c.query("UPDATE render_attempts SET state='completed',completed_at=now() WHERE id=$1",[token]); await c.query('DELETE FROM render_outbox WHERE job_id=$1',[r.id]); await c.query("INSERT INTO render_events(job_id,event_type) VALUES($1,'completed')",[r.id]); return true
    })
    if (!committed) throw new Error('Render cancelled or lease lost')
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'RENDER_FAILED'
    await renderTx(async c => {
      const { rows: [live] } = await c.query<RenderRow>('SELECT * FROM render_jobs WHERE id=$1 AND lease_token=$2 FOR UPDATE',[r.id,token]); if (!live) return
      const state = live.cancel_requested_at ? 'cancelled' : 'failed'
      await c.query('UPDATE render_jobs SET state=$3,error_code=$4,completed_at=now(),lease_token=NULL,lease_expires_at=NULL WHERE id=$1 AND lease_token=$2',[r.id,token,state,code])
      await c.query('UPDATE render_attempts SET state=$2,error_code=$3,completed_at=now() WHERE id=$1',[token,state,code]); await c.query('DELETE FROM render_outbox WHERE job_id=$1',[r.id]); await c.query('INSERT INTO render_events(job_id,event_type,detail) VALUES($1,$2,$3)',[r.id,state,JSON.stringify({code})])
    })
  } finally {
    clearInterval(heartbeat); clearTimeout(timeout); shutdown?.removeEventListener('abort',stop); await pending
    if (output && !committed) await getObjectStorage()?.delete(output.key).catch(() => undefined)
  }
}
export async function recoverRenders() {
  return renderTx(async c => {
    const { rows } = await c.query<RenderRow>("SELECT * FROM render_jobs WHERE state='rendering' AND lease_expires_at<now() FOR UPDATE SKIP LOCKED")
    for (const r of rows) {
      const state = r.cancel_requested_at ? 'cancelled' : r.attempt_count < 3 ? 'queued' : 'failed'
      await c.query("UPDATE render_attempts SET state='interrupted',completed_at=now() WHERE id=$1",[r.lease_token])
      await c.query("UPDATE render_jobs SET state=$2,generation=generation+1,progress=0,lease_token=NULL,lease_expires_at=NULL,error_code=$3,completed_at=CASE WHEN $2='queued' THEN NULL ELSE now() END WHERE id=$1",[r.id,state,state==='failed'?'RENDER_ATTEMPTS_EXHAUSTED':null])
      await c.query("INSERT INTO render_events(job_id,event_type,detail) VALUES($1,'lease_expired',$2)",[r.id,JSON.stringify({state})])
      if (state==='queued') await scheduleRender(c,r.id); else await c.query('DELETE FROM render_outbox WHERE job_id=$1',[r.id])
    }
    return rows.length
  })
}
export async function startRenderWorker() {
  const config = getVoiceConfig({ ...process.env, VOICE_REDIS_URL: process.env.RENDER_REDIS_URL ?? process.env.PROCESSING_REDIS_URL, VOICE_QUEUE_PREFIX: process.env.RENDER_QUEUE_PREFIX ?? 'capdub-phase5' }), connection = voiceRedisConnection(config)
  const queue = new Queue(RENDER_QUEUE, { connection, prefix: config.prefix, defaultJobOptions: { removeOnComplete: true, removeOnFail: true } })
  await queue.setGlobalConcurrency(1)
  const shutdown = new AbortController(), worker = new Worker<{id:string;generation:number}>(RENDER_QUEUE, job => processRender(job.data, renderVideo, shutdown.signal), { connection, prefix: config.prefix, concurrency: 1, lockDuration: leaseMs })
  worker.on('error', error => console.error('Render queue:', error.message))
  await worker.waitUntilReady()
  let reconciling = false
  const reconcile = async () => {
    if (reconciling) return
    reconciling = true
    try {
      await recoverRenders()
      await cleanupRenderOutputs()
      const { rows } = await pool.query("SELECT r.id,r.generation FROM render_jobs r JOIN render_outbox o ON o.job_id=r.id AND o.generation=r.generation WHERE r.state='queued' LIMIT 50")
      for (const r of rows) {
        const jobId=`${r.id}-${r.generation}`, existing=await queue.getJob(jobId)
        if (existing) { const state=await existing.getState(); if(state!=='completed'&&state!=='failed') continue; await existing.remove() }
        await queue.add('render',r,{jobId}); await pool.query('UPDATE render_outbox SET published_at=now() WHERE job_id=$1 AND generation=$2',[r.id,r.generation])
      }
    } finally { reconciling = false }
  }
  await reconcile(); const timer = setInterval(() => void reconcile().catch(error => console.error(error.message)),5000)
  return { close: async () => { clearInterval(timer); shutdown.abort(); await worker.close(); await queue.close() }, reconcile }
}
