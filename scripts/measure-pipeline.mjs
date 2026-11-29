#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const [origin, projectId, assetId, workerPidText, fixturePath, outputPath] = process.argv.slice(2)
if (!origin || new URL(origin).hostname !== '127.0.0.1' || !/^[0-9a-f-]{36}$/i.test(projectId ?? '') || !/^[0-9a-f-]{36}$/i.test(assetId ?? '') || !Number.isInteger(Number(workerPidText)) || !fixturePath || !outputPath) throw new Error('Usage: measure-pipeline.mjs LOOPBACK_API PROJECT_UUID ASSET_UUID WORKER_PID FIXTURE OUTPUT_JSON')
if (!process.env.MEASURE_COOKIE || !process.env.MEASURE_CSRF || !process.env.PROCESSING_WORKSPACE_ROOT) throw new Error('Supply a dedicated fixture session, CSRF token and workspace')
const pid = Number(workerPidText), workspace = process.env.PROCESSING_WORKSPACE_ROOT
const fixtures = [{ name: 'quick-30s-720p', preset: 'quick_analysis' }, { name: 'full-30s-720p', preset: 'full_analysis' }]
async function disk(path) { let bytes = 0; for (const entry of await readdir(path, { withFileTypes: true })) { const child = `${path}/${entry.name}`; if (entry.isDirectory()) bytes += await disk(child); else if (entry.isFile()) bytes += (await stat(child)).size } return bytes }
async function proc(id) { const [status, raw] = await Promise.all([readFile(`/proc/${id}/status`, 'utf8'), readFile(`/proc/${id}/stat`, 'utf8')]); const fields = raw.split(') ')[1].split(' '); return { rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0), cpuTicks: Number(fields[11]) + Number(fields[12]) } }
async function api(path, body) { const response = await fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: { Cookie: process.env.MEASURE_COOKIE, 'X-CSRF-Token': process.env.MEASURE_CSRF, 'Idempotency-Key': crypto.randomUUID(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) }); const json = await response.json(); if (!response.ok) throw new Error(`Measurement request failed ${response.status} ${json.error ?? ''}`); return json }
const fixture = await readFile(fixturePath), checksum = createHash('md5').update(fixture).digest('base64')
const report = { qualification: 'Generated development fixture only; 200ms sampling can miss short subprocess peaks; no production throughput claim', fixture: { bytes: fixture.length, checksum }, host: { workerPid: pid, workspace }, presets: [] }
for (const item of fixtures) {
  const before = await proc(pid), diskBefore = await disk(workspace), samples = [], readiness = [], started = performance.now()
  // /proc sampling is local and cheap; keep it fast enough to catch short subprocess peaks.
  const sampler = setInterval(async () => { try { samples.push({ ...(await proc(pid)), diskBytes: await disk(workspace), atMs: performance.now() - started }) } catch { /* worker exited */ } }, 200)
  // The API retains its unchanged global rate limit, so readiness is probed far less often.
  const ready = setInterval(async () => { const tick = performance.now(); try { const response = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(3000) }); await response.body?.cancel(); readiness.push({ status: response.status, ms: performance.now() - tick }) } catch { readiness.push({ status: 0, ms: null }) } }, 3000)
  let run
  try {
    run = (await api(`/api/v1/projects/${projectId}/pipelines`, { assetId, preset: item.preset })).run
    while (!['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.state)) { if (performance.now() - started > 180000) throw new Error(`${item.preset} exceeded 180 seconds`); await new Promise((resolve) => setTimeout(resolve, 2000)); run = (await api(`/api/v1/pipelines/${run.id}`)) }
  } finally { clearInterval(sampler); clearInterval(ready) }
  const detail = await api(`/api/v1/pipelines/${run.id}`), manifest = (await api(`/api/v1/pipelines/${run.id}/manifest`)).manifest, after = await proc(pid), diskAfter = await disk(workspace)
  report.presets.push({ name: item.name, preset: item.preset, state: run.state, wallMs: performance.now() - started, stageDurations: detail.stages.map((stage) => ({ kind: stage.kind, state: stage.state, durationMs: stage.durationMs, progress: stage.progress })), samples, readiness, sourceDownloadBytes: fixture.length, artifactBytes: manifest?.artifacts.reduce((total, artifact) => total + artifact.size, 0) ?? 0, quotaAfter: null, workerRssBeforeKiB: before.rssKiB, workerRssAfterKiB: after.rssKiB, workerRssPeakKiB: Math.max(before.rssKiB, after.rssKiB, ...samples.map((sample) => sample.rssKiB)), workerCpuTicks: after.cpuTicks - before.cpuTicks, tempDiskBefore: diskBefore, tempDiskAfter: diskAfter, tempDiskPeak: Math.max(diskBefore, diskAfter, ...samples.map((sample) => sample.diskBytes)) })
}
await import('node:fs/promises').then(({ writeFile }) => writeFile(outputPath, JSON.stringify(report, null, 2), { mode: 0o600 }))
console.log(JSON.stringify({ outputPath, presets: report.presets.map((item) => ({ preset: item.preset, state: item.state, wallMs: item.wallMs })) }))
