import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
const root = process.env.PROCESSING_WORKSPACE_ROOT ?? '/var/lib/capdub-phase3a/work'
try {
  const status = JSON.parse(await readFile(join(dirname(root), 'worker-status.json'), 'utf8'))
  const timestamp = Date.parse(status.lastHeartbeat)
  const maxAgeMs = Math.max(10000, Number(process.env.PROCESSING_RECONCILE_MS ?? 3000) * 3)
  if (!Number.isSafeInteger(status.pid) || !Number.isFinite(timestamp) || Date.now() - timestamp > maxAgeMs) throw new Error('stale')
  process.kill(status.pid, 0)
  console.log(JSON.stringify({ status: 'ready', pid: status.pid, ageMs: Date.now() - timestamp, active: Boolean(status.activeJobId) }))
} catch {
  console.error('PROCESSING_WORKER_UNAVAILABLE')
  process.exitCode = 1
}
