import { getObjectStorage } from '../storage/index.js'
import { renderTx } from './service.js'

/** Preserve the lease holder and completed outputs, including restorable trash projects. */
export async function cleanupRenderOutputs() {
  const storage = getObjectStorage()
  if (!storage) return 0
  return renderTx(async c => {
    const { rows } = await c.query(`SELECT o.* FROM render_outputs o
      LEFT JOIN render_jobs r ON r.id=o.job_id LEFT JOIN projects p ON p.id=r.project_id
      WHERE o.created_at < now()-interval '2 minutes'
      AND NOT (COALESCE(r.state='rendering' AND r.lease_token=o.attempt_id AND r.lease_expires_at>now(),false))
      AND NOT (COALESCE(r.state='completed' AND r.object_key=o.object_key AND p.id IS NOT NULL,false))
      ORDER BY o.created_at LIMIT 20 FOR UPDATE OF o SKIP LOCKED`)
    for (const o of rows) {
      await storage.delete(o.object_key)
      if (o.accounted) await c.query('UPDATE media_accounts SET used_bytes=GREATEST(0,used_bytes-$2) WHERE owner_id=$1', [o.owner_id,o.size_bytes])
      await c.query('DELETE FROM render_outputs WHERE object_key=$1', [o.object_key])
    }
    return rows.length
  })
}
