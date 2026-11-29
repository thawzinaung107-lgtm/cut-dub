import { createHash } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { chromium } from '@playwright/test'
const cpuTickFrequency = 100

const [origin, fixture, output, pidText] = process.argv.slice(2)
if (!origin || !fixture || !output || !/^\d+$/.test(pidText ?? '')) throw new Error('Usage: node scripts/measure-upload.mjs LOOPBACK_ORIGIN FIXTURE OUTPUT_JSON API_PID')
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname) || !process.env.MEASURE_EMAIL || !process.env.MEASURE_PASSWORD) throw new Error('Explicit local test account required')
const pid = Number(pidText)
const memory = async () => {
  const status = await readFile(`/proc/${pid}/status`, 'utf8')
  const cpu = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1].split(' ')
  return { rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]), highWaterKiB: Number(status.match(/^VmHWM:\s+(\d+)/m)?.[1]), userTicks: Number(cpu[11]), systemTicks: Number(cpu[12]) }
}
const checksum = async (path) => { const hash = createHash('md5'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('base64') }
const browser = await chromium.launch()
const samples = [], health = []
let interval
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.goto(`${origin}/sign-in`)
  await page.locator('select').first().selectOption('en')
  await page.getByLabel('Email address').fill(process.env.MEASURE_EMAIL)
  await page.getByLabel('Password').fill(process.env.MEASURE_PASSWORD)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.locator('.pd-hero').waitFor()
  await page.getByRole('button', { name: 'New project', exact: false }).first().click()
  await page.getByTestId('media-upload-input').waitFor()
  const projectId = new URL(page.url()).pathname.split('/').at(-1)
  const before = await memory()
  const timings = []
  page.on('requestfinished', async (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).origin !== new URL(origin).origin) {
      const response = await request.response()
      timings.push({ part: new URL(request.url()).searchParams.get('partNumber'), status: response?.status(), timing: request.timing() })
    }
  })
  let sampling = false
  interval = setInterval(async () => {
    if (sampling) return
    sampling = true
    try {
      samples.push(await memory())
      const start = performance.now(), response = await fetch(process.env.API_HEALTH_URL ?? `${origin}/health/ready`)
      await response.body?.cancel()
      health.push({ status: response.status, elapsedMs: performance.now() - start })
    } finally { sampling = false }
  }, 100)
  const start = performance.now()
  await page.getByTestId('media-upload-input').setInputFiles(fixture)
  await page.locator('[data-testid^="upload-row-"][data-status="complete"]').waitFor({ timeout: 90000 })
  const elapsedMs = performance.now() - start
  clearInterval(interval)
  const after = await memory()
  const detail = await (await page.request.get(`${origin}/api/v1/projects/${projectId}/media`)).json()
  const upload = detail.uploads.find((item) => item.status === 'complete')
  if (!upload) throw new Error('Measured upload did not complete')
  const cookies = await page.context().cookies()
  const csrf = cookies.find((item) => item.name === 'capdub_csrf')?.value
  const signed = await (await page.request.post(`${origin}/api/v1/media/${upload.assetId}/url`, { data: { disposition: 'attachment' }, headers: { 'x-csrf-token': csrf } })).json()
  const response = await fetch(signed.url)
  const downloaded = createHash('md5'); let downloadedBytes = 0
  for await (const chunk of response.body) { downloaded.update(chunk); downloadedBytes += chunk.byteLength }
  const expectedChecksum = await checksum(fixture)
  const actualChecksum = downloaded.digest('base64')
  if (actualChecksum !== expectedChecksum || downloadedBytes !== (await stat(fixture)).size) throw new Error('Measured file integrity mismatch')
  const requestStart = Math.min(...timings.map((item) => item.timing.startTime))
  const requestEnd = Math.max(...timings.map((item) => item.timing.startTime + item.timing.responseEnd))
  const result = {
    provider: 'local RustFS 1.0.7, not Cloudflare R2', fixtureBytes: downloadedBytes,
    elapsedMs, endToEndMiBPerSecond: downloadedBytes / 1048576 / (elapsedMs / 1000),
    directPutElapsedMs: requestEnd - requestStart, directPutMiBPerSecond: downloadedBytes / 1048576 / ((requestEnd - requestStart) / 1000),
    parts: timings.map(({ part, status, timing }) => ({ part, status, durationMs: timing.responseEnd })),
    checksumMatched: actualChecksum === expectedChecksum, before, after,
    peakRssKiB: Math.max(before.rssKiB, after.rssKiB, ...samples.map((item) => item.rssKiB)),
    apiCpuSeconds: Number(((after.userTicks + after.systemTicks - before.userTicks - before.systemTicks) / cpuTickFrequency).toFixed(2)),
    cpuTickFrequency, healthSamples: health,
    usage: detail.usage, sampledMemory: samples, projectId, assetId: upload.assetId,
    qualification: 'One local 65 MiB upload with loopback storage and concurrent host activity; not a 2 GiB, 120-minute or sustained capacity test.'
  }
  await writeFile(output, JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ ...result, sampledMemory: `${samples.length} samples retained in output`, healthSamples: { count: health.length, maxMs: Math.max(...health.map((item) => item.elapsedMs)), statuses: [...new Set(health.map((item) => item.status))] } }, null, 2))
} finally { clearInterval(interval); await browser.close() }
