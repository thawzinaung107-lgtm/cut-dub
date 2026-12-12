import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, statfs, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { bundle } from '@remotion/bundler'
import { renderMedia, selectComposition, makeCancelSignal } from '@remotion/renderer'
import { compositionSchema, type CompositionInput } from '../../shared/composition.js'
import { getObjectStorage } from '../storage/index.js'
import { RenderError, type RenderSnapshot } from './service.js'
const exec = promisify(execFile)
let bundled: Promise<string> | undefined
export interface RenderOutput { key: string; manifest: Record<string, unknown> }
export async function renderVideo(snapshot: RenderSnapshot, id: string, attempt: string, signal: AbortSignal, progress: (value: number) => void): Promise<RenderOutput> {
  const doc = compositionSchema.parse(snapshot.document), storage = getObjectStorage()
  if (!storage?.putGenerated) throw new RenderError(503, 'RENDER_STORAGE_UNAVAILABLE')
  const root = resolve(process.env.RENDER_WORKSPACE_ROOT ?? 'var/render-work'); await mkdir(root, { recursive: true, mode: 0o700 })
  const inputBytes = snapshot.assets.reduce((n,a) => n+a.size,0)
  if (inputBytes > 3 * 1024 ** 3) throw new RenderError(413, 'RENDER_DISK_LIMIT')
  const disk = await statfs(root)
  if (disk.bavail * disk.bsize < inputBytes + 2 * 1024 ** 3) throw new RenderError(503, 'RENDER_DISK_UNAVAILABLE')
  const directory = await mkdtemp(join(root, 'job-')), files = new Map<string, { path: string; mime: string }>()
  const server = createServer(async (req, res) => {
    const file = files.get((req.url ?? '').split('?')[0])
    if (!file) { res.writeHead(404).end(); return }
    try {
      const info = await stat(file.path), range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
      const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1
      if (start > end || start >= info.size) { res.writeHead(416).end(); return }
      res.writeHead(range ? 206 : 200, { 'Content-Type': file.mime, 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {}) })
      if (req.method === 'HEAD') res.end(); else createReadStream(file.path, { start, end }).on('error', () => res.destroy()).pipe(res)
    } catch { res.writeHead(500).end() }
  })
  const started = Date.now(), cancel = makeCancelSignal(), abort = () => cancel.cancel()
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    let total = 0
    for (const [index, a] of snapshot.assets.entries()) {
      const head = await storage.head(a.key)
      if (!head || head.etag !== a.etag || head.size !== a.size) throw new RenderError(409, 'RENDER_SOURCE_CHANGED')
      total += a.size; if (total > 3 * 1024 ** 3) throw new RenderError(413, 'RENDER_DISK_LIMIT')
      const path = join(directory, `input-${index}`)
      await pipeline(storage.readStream({ key: a.key, etag: a.etag, expectedSize: a.size, signal }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
      const sha256 = /^[a-f0-9]{64}$/.test(a.checksum), hash = createHash(sha256 ? 'sha256' : 'md5')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      if (hash.digest(sha256 ? 'hex' : 'base64') !== a.checksum) throw new RenderError(409, 'RENDER_SOURCE_CHANGED')
      files.set(`/input-${index}`, { path, mime: a.mime })
    }
    const font = resolve('node_modules/@fontsource/padauk/files/padauk-myanmar-400-normal.woff2')
    files.set('/font.woff2', { path: font, mime: 'font/woff2' })
    const latinFont = resolve('node_modules/@fontsource/padauk/files/padauk-latin-400-normal.woff2')
    files.set('/latin-font.woff2', { path: latinFont, mime: 'font/woff2' })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Render server failed')
    const origin = `http://127.0.0.1:${address.port}`, urls: Record<string,string> = {}
    snapshot.assets.forEach((a, i) => { urls[a.id] = `${origin}/input-${i}` })
    const inputProps: CompositionInput = { document: doc, urls, fontUrl: `${origin}/font.woff2`, latinFontUrl: `${origin}/latin-font.woff2` }
    bundled ??= bundle({ entryPoint: resolve('packages/video-composition/src/index.tsx'), enableCaching: false }).catch(error => { bundled = undefined; throw error })
    const serveUrl = await bundled
    signal.throwIfAborted()
    const composition = await selectComposition({ serveUrl, id: 'FinalVideo', inputProps, timeoutInMilliseconds: 60000 })
    const output = join(directory, 'final.mp4')
    await renderMedia({ serveUrl, composition, inputProps, outputLocation: output, codec: 'h264', audioCodec: 'aac', pixelFormat: 'yuv420p', crf: 20, concurrency: 1, enforceAudioTrack: true, cancelSignal: cancel.cancelSignal, timeoutInMilliseconds: 60000, onProgress: p => progress(Math.min(95, Math.round(p.progress * 95))) })
    signal.throwIfAborted()
    const { stdout } = await exec('/usr/bin/ffprobe', ['-v','error','-show_streams','-show_format','-of','json',output], { timeout: 30000, maxBuffer: 1024 * 1024, signal })
    const probe = JSON.parse(stdout), video = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'video'), audio = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio')
    if (video?.codec_name !== 'h264' || audio?.codec_name !== 'aac' || video.width !== doc.width || video.height !== doc.height || video.avg_frame_rate !== '30/1' || Number(video.nb_frames) !== doc.durationInFrames || Math.abs(Number(probe.format.duration) - doc.durationInFrames / doc.fps) > .1) throw new RenderError(409, 'RENDER_OUTPUT_INVALID')
    const info = await stat(output); if (info.size > 1024 ** 3) throw new RenderError(413, 'RENDER_OUTPUT_LIMIT')
    const hash = createHash('md5'); for await (const chunk of createReadStream(output)) hash.update(chunk)
    const checksum = hash.digest('base64'), key = `final/renders/${id}/${attempt}`
    await storage.putGenerated({ key, source: createReadStream(output), size: info.size, mimeType: 'video/mp4', checksum, signal })
    return { key, manifest: { engineVersion: doc.engineVersion, width: doc.width, height: doc.height, fps: doc.fps, frames: doc.durationInFrames, duration: Number(probe.format.duration), videoCodec: video.codec_name, audioCodec: audio.codec_name, size: info.size, checksum, fontChecksum: createHash('sha256').update(await readFile(font)).digest('hex'), latinFontChecksum: createHash('sha256').update(await readFile(latinFont)).digest('hex'), elapsedMs: Date.now() - started, peakRssBytes: process.resourceUsage().maxRSS * 1024, sourceIds: snapshot.assets.map(a => a.id) } }
  } finally {
    signal.removeEventListener('abort', abort)
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()))
    await rm(directory, { recursive: true, force: true })
  }
}
