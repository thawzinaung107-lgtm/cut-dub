import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
const [mode, origin, projectId, assetId, output] = process.argv.slice(2)
if (!['enqueue', 'observe'].includes(mode) || new URL(origin).hostname !== '127.0.0.1' || !process.env.MEASURE_COOKIE || !process.env.MEASURE_CSRF) throw new Error('Usage: verify-processing-outage.mjs enqueue|observe LOOPBACK_API PROJECT ASSET OUTPUT; supply isolated fixture session via env')
async function request(path, method = 'GET', body) {
  const response = await fetch(`${origin}${path}`, { method, headers: { cookie: process.env.MEASURE_COOKIE, 'x-csrf-token': process.env.MEASURE_CSRF, 'idempotency-key': crypto.randomUUID(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) })
  const payload = await response.json()
  if (!response.ok) throw new Error(`Fault verification API failed: ${response.status} ${payload.error ?? ''}`)
  return payload
}
if (mode === 'enqueue') {
  const { job } = await request(`/api/v1/projects/${projectId}/processing-jobs`, 'POST', { assetId, type: 'media_probe' })
  console.log(JSON.stringify({ jobId: job.id, status: job.status, acceptedDuringQueueOutage: true }))
  await writeFile(output, JSON.stringify({ jobId: job.id, status: job.status }, null, 2))
} else {
  const { readFile } = await import('node:fs/promises')
  const { jobId } = JSON.parse(await readFile(output, 'utf8'))
  const deadline = Date.now() + 10000
  let job
  while (Date.now() < deadline) {
    job = (await request(`/api/v1/processing-jobs/${jobId}`)).job
    if (['completed', 'failed', 'cancelled'].includes(job.status)) break
    await delay(100)
  }
  console.log(JSON.stringify({ jobId, status: job.status, attemptCount: job.attemptCount, result: job.outputMetadata }))
  if (job.status !== 'completed') process.exitCode = 1
}
