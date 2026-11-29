import { chromium } from '@playwright/test'
import { readdir, readFile, stat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const [url, build, output] = process.argv.slice(2)
if (!url || !build || !output) throw new Error('Usage: node scripts/measure-performance.mjs URL BUILD_DIR OUTPUT.json')
const files = await readdir(join(build, 'assets'))
const bundle = []
for (const name of files.filter((file) => /\.(js|css)$/.test(file))) {
  const bytes = await readFile(join(build, 'assets', name))
  bundle.push({ name, bytes: bytes.length, gzipBytes: gzipSync(bytes).length })
}
const browser = await chromium.launch()
const runs = []
try {
  for (let index = 0; index < 3; index++) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 1_250_000, uploadThroughput: 625_000 })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    await page.addInitScript(() => {
      window.__capdubLcp = 0
      new PerformanceObserver((list) => { for (const item of list.getEntries()) window.__capdubLcp = item.startTime }).observe({ type: 'largest-contentful-paint', buffered: true })
    })
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.evaluate(() => document.fonts.ready)
    const metrics = await page.evaluate(() => {
      const navigation = performance.getEntriesByType('navigation')[0]
      const resources = performance.getEntriesByType('resource')
      return { domContentLoadedMs: navigation.domContentLoadedEventEnd, loadMs: navigation.loadEventEnd, fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null, lcpMs: window.__capdubLcp, requests: resources.length + 1, scriptBytes: resources.filter((entry) => entry.initiatorType === 'script').reduce((total, entry) => total + entry.decodedBodySize, 0), fonts: resources.filter((entry) => /woff|fonts\./.test(entry.name)).map((entry) => entry.name) }
    })
    runs.push({ ...metrics, errors })
    await context.close()
  }
} finally { await browser.close() }
await mkdir(output.slice(0, output.lastIndexOf('/')) || '.', { recursive: true })
const result = { url, controlled: { runs: 3, cache: 'disabled per new context', cpuSlowdown: 4, latencyMs: 40, downloadBytesPerSecond: 1250000 }, bundle, totalJsBytes: bundle.filter((file) => file.name.endsWith('.js')).reduce((sum, file) => sum + file.bytes, 0), totalJsGzipBytes: bundle.filter((file) => file.name.endsWith('.js')).reduce((sum, file) => sum + file.gzipBytes, 0), runs }
await writeFile(output, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
