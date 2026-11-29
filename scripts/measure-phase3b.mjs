import { createHash } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const [origin, projectId, assetId, workerPidText, fixturePath, outputPath] = process.argv.slice(2)
if (!origin || new URL(origin).hostname !== '127.0.0.1' || !/^[0-9a-f-]{36}$/i.test(projectId ?? '') || !/^[0-9a-f-]{36}$/i.test(assetId ?? '') || !Number.isInteger(Number(workerPidText)) || !fixturePath || !outputPath) throw new Error('Usage: measure-phase3b.mjs LOOPBACK_API PROJECT_UUID ASSET_UUID WORKER_PID FIXTURE OUTPUT_JSON')
if (!process.env.MEASURE_COOKIE || !process.env.MEASURE_CSRF || !process.env.PROCESSING_WORKSPACE_ROOT) throw new Error('Supply a dedicated fixture session and workspace in MEASURE_COOKIE/MEASURE_CSRF/PROCESSING_WORKSPACE_ROOT')
const pid = Number(workerPidText), root = process.env.PROCESSING_WORKSPACE_ROOT, tickHz = Number(process.env.TICK_HZ ?? 100)
const requested = process.env.MEASURE_TYPE
if (requested && !['scene_detect','keyframe_extract','thumbnail_generate','audio_extract','waveform_generate','proxy_generate'].includes(requested)) throw new Error('MEASURE_TYPE must be an approved processing job')
const types = ['scene_detect', 'keyframe_extract', 'thumbnail_generate', 'audio_extract', 'waveform_generate', 'proxy_generate']
async function processState(id) {
  const [status, raw] = await Promise.all([readFile(`/proc/${id}/status`, 'utf8'), readFile(`/proc/${id}/stat`, 'utf8')])
  const fields = raw.split(') ')[1].split(' ')
  return { rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0), cpuTicks: Number(fields[11]) + Number(fields[12]), childTicks: Number(fields[13]) + Number(fields[14]) }
}
async function disk(path) {
  let bytes = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = `${path}/${entry.name}`
    if (entry.isDirectory()) bytes += await disk(child)
    else if (entry.isFile()) bytes += (await stat(child)).size
  }
  return bytes
}
async function api(path, body) {
  const response = await fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: { Cookie: process.env.MEASURE_COOKIE, 'X-CSRF-Token': process.env.MEASURE_CSRF, 'Idempotency-Key': crypto.randomUUID(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) })
  const json = await response.json()
  if (!response.ok) throw new Error(`Measurement request failed ${response.status} ${json.error ?? ''}`)
  return json
}
const fixture = await readFile(fixturePath), fixtureChecksum = createHash('md5').update(fixture).digest('base64')
const beginDisk = await disk(root)
const report = { qualification: 'Generated development fixture; 500ms sampling may miss subprocess peaks. /proc waited-child CPU is aggregate and not decoder-only; readiness checks retain production rate limiting; no production throughput claim', fixtureBytes: fixture.length, fixtureChecksum, tickHz, jobs: [] }
for (const type of requested ? [requested] : types) {
  const before = await processState(pid), baselineDisk = await disk(root), samples = [], readiness = []
  let sampling = false
  const sampler = setInterval(async () => {
    if (sampling) return
    sampling = true
    try {
      const started = performance.now()
      const response = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(3000) }).catch(() => null)
      if (response) await response.body?.cancel()
      readiness.push({ status: response?.status ?? 0, ms: performance.now() - started })
      samples.push({ ...(await processState(pid)), diskBytes: await disk(root) })
    } catch { readiness.push({ status: 0, ms: null }) }
    finally { sampling = false }
  }, 500)
  const started = performance.now()
  let job
  try {
    const created = await api(`/api/v1/projects/${projectId}/processing-jobs`, { assetId, type, ...(type === 'keyframe_extract' ? { config: { frameCount: 3 } } : {}) })
    job = created.job
    while (!['completed','failed','cancelled'].includes(job.status)) {
      if (performance.now() - started > 30000) throw new Error(`Job ${type} exceeded 30 seconds`)
      await new Promise((resolve) => setTimeout(resolve, 300))
      job = (await api(`/api/v1/processing-jobs/${job.id}`)).job
    }
  } finally { clearInterval(sampler); while (sampling) await new Promise((resolve) => setTimeout(resolve, 5)) }
  const after = await processState(pid)
  const result = job.status === 'completed' ? (await api(`/api/v1/processing-jobs/${job.id}/results`)).result : null
  report.jobs.push({ type, jobId: job.id, status: job.status, errorCode: job.errorCode, durationMs: performance.now() - started, sourceDurationUs: result?.durationUs ?? (result?.duration == null ? null : Math.round(result.duration * 1e6)), workerRssIdleKiB: before.rssKiB, workerRssPeakSampleKiB: Math.max(before.rssKiB, after.rssKiB, ...samples.map((sample) => sample.rssKiB)), workerCpuSeconds: (after.cpuTicks - before.cpuTicks) / tickHz, childCpuSeconds: (after.childTicks - before.childTicks) / tickHz, tempPeakBytes: Math.max(baselineDisk, ...samples.map((sample) => sample.diskBytes)), tempAfterBytes: await disk(root), artifactBytes: result?.artifacts?.reduce((total, artifact) => total + artifact.size, 0) ?? 0, artifactCount: result?.artifacts?.length ?? 0, sceneCount: result?.scenes?.length ?? 0, frameCount: result?.frames?.length ?? 0, readinessCount: readiness.length, readinessStatuses: [...new Set(readiness.map((sample) => sample.status))], readinessMaxMs: Math.max(0, ...readiness.map((sample) => sample.ms ?? 0)) })
}
report.tempBeforeBytes = beginDisk
report.tempAfterBytes = await disk(root)
await writeFile(outputPath, JSON.stringify(report, null, 2), { mode: 0o600 })
console.log(JSON.stringify({ fixtureBytes: report.fixtureBytes, jobs: report.jobs.map(({ type, status, durationMs, artifactBytes, sceneCount, frameCount }) => ({ type, status, durationMs, artifactBytes, sceneCount, frameCount })), outputWritten: true }))
if (report.jobs.some((job) => job.status !== 'completed' || job.readinessStatuses.some((status) => status !== 200)) || report.tempBeforeBytes !== report.tempAfterBytes) process.exitCode = 1
