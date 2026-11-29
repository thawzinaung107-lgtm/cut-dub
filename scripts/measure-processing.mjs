import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { request as httpRequest } from 'node:http'

const [origin, projectId, assetId, workerPidText, output] = process.argv.slice(2)
const workerPid = Number(workerPidText)
if (!origin || new URL(origin).hostname !== '127.0.0.1' || !/^[0-9a-f-]{36}$/i.test(projectId ?? '') || !/^[0-9a-f-]{36}$/i.test(assetId ?? '') || !Number.isSafeInteger(workerPid) || workerPid < 1 || !output) throw new Error('Usage: node scripts/measure-processing.mjs LOOPBACK_API PROJECT_UUID ASSET_UUID WORKER_PID OUTPUT_JSON')
if (!process.env.MEASURE_COOKIE || !process.env.MEASURE_CSRF) throw new Error('Supply dedicated fixture session in MEASURE_COOKIE and MEASURE_CSRF; never log these')
const root = process.env.PROCESSING_WORKSPACE_ROOT ?? '/var/lib/capdub-phase3a/work'
const tickHz = 100 // Linux x86_64 USER_HZ; checked with getconf CLK_TCK for recorded execution.
async function processState(pid) {
  const [status, raw] = await Promise.all([readFile(`/proc/${pid}/status`, 'utf8'), readFile(`/proc/${pid}/stat`, 'utf8')])
  const fields = raw.split(') ')[1].split(' ')
  return { rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0), hwmKiB: Number(status.match(/^VmHWM:\s+(\d+)/m)?.[1] ?? 0), cpuTicks: Number(fields[11]) + Number(fields[12]), childCpuTicks: Number(fields[13]) + Number(fields[14]) }
}
async function disk(path) {
  let bytes = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const name = `${path}/${entry.name}`
    if (entry.isDirectory()) bytes += await disk(name)
    else if (entry.isFile()) bytes += (await stat(name)).size
  }
  return bytes
}
async function api(path, method = 'GET', payload) {
  const response = await fetch(`${origin}${path}`, { method, headers: { Cookie: process.env.MEASURE_COOKIE, 'X-CSRF-Token': process.env.MEASURE_CSRF, 'Idempotency-Key': crypto.randomUUID(), ...(payload ? { 'Content-Type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(5000) })
  const body = await response.json()
  if (!response.ok) throw new Error(`Measurement request failed ${response.status} ${body.error ?? ''}`)
  return body
}
function health() {
  const begin = performance.now()
  return new Promise((resolve) => {
    const request = httpRequest(`${origin}/health/ready`, { localAddress: '127.0.0.199', timeout: 3000 }, (response) => { response.resume(); response.on('end', () => resolve({ status: response.statusCode, ms: performance.now() - begin })) })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve({ status: 0, ms: performance.now() - begin }))
    request.end()
  })
}
const before = await processState(workerPid), idleDiskBytes = await disk(root), samples = [], responses = []
let sampling = false
const timer = setInterval(async () => {
  if (sampling) return
  sampling = true
  try { samples.push({ atMs: performance.now(), ...await processState(workerPid), tempBytes: await disk(root) }); responses.push(await health()) }
  finally { sampling = false }
}, 20)
const begin = performance.now()
let job
try {
  job = (await api(`/api/v1/projects/${projectId}/processing-jobs`, 'POST', { assetId, type: 'media_probe' })).job
  const deadline = begin + 10000
  while (!['completed', 'failed', 'cancelled'].includes(job.status)) {
    if (performance.now() > deadline) throw new Error('Scaled measurement exceeded 10 seconds')
    await new Promise((resolve) => setTimeout(resolve, 100))
    job = (await api(`/api/v1/processing-jobs/${job.id}`)).job
  }
} finally { clearInterval(timer) }
const elapsedMs = performance.now() - begin
while (sampling) await new Promise((resolve) => setTimeout(resolve, 5))
const after = await processState(workerPid)
const report = { qualification: 'Single small generated local fixture with 20ms sampling. Child CPU includes waited subprocess orchestration; not production throughput, full FFmpeg decoding, or scalability evidence.', jobId: job.id, status: job.status, result: job.outputMetadata, elapsedMs, workerIdleRssKiB: before.rssKiB, workerPeakRssKiB: Math.max(after.hwmKiB, ...samples.map((sample) => sample.rssKiB)), workerCpuSeconds: (after.cpuTicks - before.cpuTicks) / tickHz, subprocessCpuSeconds: (after.childCpuTicks - before.childCpuTicks) / tickHz, tickHz, tempBeforeBytes: idleDiskBytes, tempPeakBytes: Math.max(idleDiskBytes, ...samples.map((sample) => sample.tempBytes)), tempAfterBytes: await disk(root), apiRequests: responses.length, apiStatuses: [...new Set(responses.map((response) => response.status))], apiMaxMs: Math.max(0, ...responses.map((response) => response.ms)), samples }
await writeFile(output, JSON.stringify(report, null, 2))
console.log(JSON.stringify({ ...report, samples: `${samples.length} samples in output` }, null, 2))
if (job.status !== 'completed' || report.tempAfterBytes !== idleDiskBytes || report.apiStatuses.some((status) => status !== 200)) process.exitCode = 1
