import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { writeFile } from 'node:fs/promises'

// Run only inside an explicitly bounded transient systemd unit. This modest
// 64MiB / 500ms allocation+CPU workload is deliberately not host exhaustion.
if (process.env.CAPDUB_CONTROLLED_PRESSURE !== '1') throw new Error('Explicit isolated pressure opt-in required')
const [origin, output] = process.argv.slice(2)
if (!origin || new URL(origin).hostname !== '127.0.0.1' || !output) throw new Error('Usage: processing-pressure.mjs LOOPBACK_API OUTPUT_JSON')
const memory = Buffer.alloc(64 * 1024 * 1024, 1)
const start = performance.now(), observations = []
let accumulator = 0
while (performance.now() - start < 500) {
  const begin = performance.now()
  const response = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(2000) })
  await response.body?.cancel()
  observations.push({ status: response.status, ms: performance.now() - begin })
  // Tiny bounded CPU bursts yield between requests instead of pinning all CPUs.
  for (let i = 0; i < 100000; i++) accumulator ^= memory[(i * 17) % memory.length]
  await delay(10)
}
const report = { controlledBytes: memory.length, elapsedMs: performance.now() - start, apiSamples: observations.length, statuses: [...new Set(observations.map((value) => value.status))], maxResponseMs: Math.max(...observations.map((value) => value.ms)), cpuUsage: process.cpuUsage(), maxRSSKiB: process.resourceUsage().maxRSS, accumulator, qualification: '64MiB and ~500ms bounded isolated pressure only; not host exhaustion or production load capacity.' }
await writeFile(output, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
if (report.statuses.some((status) => status !== 200)) process.exitCode = 1
