import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { PoolClient } from 'pg'
import { processingInputSchema, type GeneratedArtifact, type ProcessingManifest, type ProbeMetadata, type ProcessingInput, type ProcessingType } from '../../shared/processing.js'
import { StorageError, type ObjectStorage } from '../storage/types.js'
import type { ProcessingConfig } from './config.js'
import { normalizeProbe, ProbeError, runSandbox, sandboxArguments, type ProbeInput } from './probe.js'
import { withSource } from './workspace.js'

export interface GeneratedOutput { manifest: ProcessingManifest; objects: { dto: GeneratedArtifact; key: string; etag: string; checksum: string }[] }
export interface EngineContext {
  client: PoolClient; provider: ObjectStorage; input: ProbeInput; ownerId: string; jobId: string; assetId: string; attemptId: string
  type: Exclude<ProcessingType, 'media_probe'>; options: ProcessingInput & { reuseAudioArtifactId?: string }; signal: AbortSignal; config: ProcessingConfig
  /** Real FFmpeg out_time fractions only; undefined means the stage cannot measure progress. */
  onProgress?: (fraction: number) => void
}
type Context = EngineContext
interface ExecuteOptions { onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: Buffer) => void; totalUs?: number }
const MiB = 1024 * 1024
const abortReason = (signal: AbortSignal): ProbeError => signal.reason instanceof ProbeError ? signal.reason : new ProbeError('PROCESSING_CANCELLED')
function boundedUs(seconds: number): number {
  const value = Math.round(seconds * 1_000_000)
  if (!Number.isSafeInteger(value) || value < 0) throw new ProbeError('PROCESSING_DURATION_INVALID')
  return value
}
function sandboxArgs(file: string, directory: string, ffmpegArgs: string[], config: ProcessingConfig) {
  const previous = sandboxArguments(file, config)
  const end = previous.indexOf('--')
  return [...previous.slice(0, end), '--bind', directory, '/out', '--', '/usr/bin/ffmpeg', '-hide_banner', '-nostdin', '-v', 'error', '-threads', '2', '-filter_threads', '2', '-filter_complex_threads', '2', '-protocol_whitelist', 'file,pipe', ...ffmpegArgs]
}
async function execute(ctx: Context, file: string, directory: string, args: string[], options: ExecuteOptions = {}) {
  if (ctx.signal.aborted) throw abortReason(ctx.signal)
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const measured = options.totalUs !== undefined && ctx.onProgress !== undefined
  const invocation = measured ? ['-progress', 'pipe:2', '-nostats', ...args] : args
  const child = spawn('/usr/bin/prlimit', ['--as=1610612736', '--cpu=600', '--nofile=64', '--nproc=256', '--core=0', '--', ctx.config.sandbox, ...sandboxArgs(file, directory, invocation, ctx.config)], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { PATH: '/usr/bin', LANG: 'C' } })
  let stdout = 0, stderr = 0, failure: ProbeError | null = null
  let killer: NodeJS.Timeout | undefined
  let progressBuffer = ''
  const kill = (signal: NodeJS.Signals) => { if (child.pid) { try { process.kill(-child.pid, signal) } catch { /* already exited */ } } }
  const fail = (reason: ProbeError) => {
    if (failure) return
    failure = reason
    kill('SIGTERM')
    killer = setTimeout(() => kill('SIGKILL'), ctx.config.killGraceMs)
    killer.unref()
  }
  const abort = () => fail(abortReason(ctx.signal))
  ctx.signal.addEventListener('abort', abort, { once: true })
  if (ctx.signal.aborted) abort()
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.byteLength
    if (stdout > (options.onStdout ? Math.min(ctx.config.maxDurationSeconds * 32000 + 65536, 256 * MiB) : ctx.config.maxOutputBytes)) fail(new ProbeError('PROCESSING_OUTPUT_LIMIT'))
    else if (!failure) { try { options.onStdout?.(chunk) } catch (error) { fail(error instanceof ProbeError ? error : new ProbeError('PROCESSING_OUTPUT_INVALID')) } }
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.byteLength
    if (stderr > ctx.config.maxOutputBytes) { fail(new ProbeError('PROCESSING_OUTPUT_LIMIT')); return }
    if (failure) return
    const text = chunk.toString('utf8')
    if (measured && text.includes('out_time_us=')) {
      progressBuffer = (progressBuffer + text).slice(-4096)
      const matches = [...progressBuffer.matchAll(/out_time_us=(\d+)/g)]
      const last = matches.at(-1)
      if (last) ctx.onProgress!(Math.min(1, Number(last[1]) / options.totalUs!))
      progressBuffer = progressBuffer.slice(progressBuffer.lastIndexOf('out_time_us='))
    }
    try { options.onStderr?.(chunk) } catch (error) { fail(error instanceof ProbeError ? error : new ProbeError('PROCESSING_OUTPUT_INVALID')) }
  })
  child.on('error', () => fail(new ProbeError('SANDBOX_UNAVAILABLE', true)))
  child.on('close', (code) => {
    ctx.signal.removeEventListener('abort', abort)
    clearTimeout(killer)
    if (failure) reject(failure)
    else if (code !== 0) reject(new ProbeError('PROCESSING_INVALID_MEDIA'))
    else resolve()
  })
  await promise
}
async function generated(ctx: Context, output: GeneratedOutput, path: string, kind: GeneratedArtifact['kind'], ordinal: number, mimeType: 'image/jpeg' | 'audio/wav' | 'video/mp4', metadata: Record<string, unknown>, budget: number) {
  if (ctx.signal.aborted) throw abortReason(ctx.signal)
  const file = await stat(path)
  if (!file.isFile() || file.size <= 0 || file.size + output.manifest.artifacts.reduce((total, artifact) => total + artifact.size, 0) > budget) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
  const digest = createHash('md5')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  const checksum = digest.digest('base64')
  const fingerprint = createHash('sha256').update(`${ctx.jobId}:${ctx.attemptId}:${kind}:${ordinal}`).digest('hex')
  const id = `${fingerprint.slice(0, 8)}-${fingerprint.slice(8, 12)}-4${fingerprint.slice(13, 16)}-8${fingerprint.slice(17, 20)}-${fingerprint.slice(20, 32)}`
  const key = `final/${ctx.ownerId}/${ctx.jobId}/${ctx.attemptId}/${kind}/${ordinal}`
  const { rows: [current] } = await ctx.client.query<{ lease_token: string }>("SELECT lease_token FROM processing_jobs WHERE id=$1 AND lease_token=$2 AND lease_expires_at>now() AND status='running'", [ctx.jobId, ctx.attemptId])
  if (!current) throw new ProbeError('WORKER_LEASE_LOST', true)
  const { rows: [record] } = await ctx.client.query<{ id: string; checksum: string; size_bytes: string }>("INSERT INTO processing_generated_artifacts(id,job_id,attempt_id,owner_id,kind,ordinal,object_key,mime_type,size_bytes,checksum,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(job_id,attempt_id,kind,ordinal) DO UPDATE SET updated_at=processing_generated_artifacts.updated_at RETURNING id,checksum,size_bytes", [id, ctx.jobId, ctx.attemptId, ctx.ownerId, kind, ordinal, key, mimeType, file.size, checksum, JSON.stringify(metadata)])
  if (record.id !== id || record.checksum !== checksum || Number(record.size_bytes) !== file.size) throw new ProbeError('PROCESSING_ARTIFACT_CONFLICT')
  const provider = ctx.provider
  if (!provider.putGenerated) throw new ProbeError('STORAGE_UNAVAILABLE', true)
  const stored = await provider.putGenerated({ key, source: createReadStream(path), size: file.size, mimeType, checksum, signal: ctx.signal })
  await ctx.client.query('UPDATE processing_generated_artifacts SET etag=$2,updated_at=now() WHERE id=$1', [id, stored.etag])
  const dto = { id, kind, ordinal, mimeType, size: file.size, checksum, metadata }
  output.objects.push({ dto, key, etag: stored.etag, checksum })
  output.manifest.artifacts.push(dto)
  return dto
}
function sceneRanges(cuts: number[], durationUs: number, minimum: number, maxScenes: number) {
  const boundaries: { timeUs: number; method: 'detected' | 'fallback'; score: number | null }[] = [{ timeUs: 0, method: 'fallback', score: null }]
  for (const cut of cuts) {
    if (cut - boundaries.at(-1)!.timeUs < minimum || durationUs - cut < minimum) continue
    if (boundaries.length >= maxScenes) throw new ProbeError('PROCESSING_SCENE_LIMIT')
    boundaries.push({ timeUs: cut, method: 'detected', score: null })
  }
  if (boundaries.length === 1) {
    if (Math.ceil(durationUs / 30_000_000) > maxScenes) throw new ProbeError('PROCESSING_SCENE_LIMIT')
    for (let point = 30_000_000; point < durationUs; point += 30_000_000) boundaries.push({ timeUs: point, method: 'fallback', score: null })
  }
  return boundaries.map((boundary, index) => ({ id: `scene-${String(index + 1).padStart(4, '0')}`, startUs: boundary.timeUs, endUs: boundaries[index + 1]?.timeUs ?? durationUs, durationUs: (boundaries[index + 1]?.timeUs ?? durationUs) - boundary.timeUs, method: index && boundary.method === 'detected' ? 'detected' as const : 'fallback' as const, score: boundary.score }))
}
async function detectScenes(ctx: Context, source: string, directory: string, durationUs: number, videoStartUs = 0) {
  const threshold = ctx.options.sceneThreshold ?? 0.35
  const minUs = boundedUs(ctx.options.minSceneSeconds ?? 1)
  const maxScenes = ctx.options.maxScenes ?? 120
  let stdout = ''
  const cuts: number[] = []
  await execute(ctx, source, directory, ['-loglevel', 'info', '-i', '/input', '-map', '0:v:0', '-vf', `select=gt(scene\\,${threshold}),showinfo`, '-an', '-f', 'null', '-'], {
    totalUs: durationUs,
    onStderr: (chunk) => {
      stdout += chunk.toString('utf8')
      for (const line of stdout.split('\n').slice(0, -1)) {
        const match = /\[Parsed_showinfo_\d+[^\]]*\].*?pts_time:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
        if (match) { const us = boundedUs(Number(match[1])) - videoStartUs; if (us > 0 && us < durationUs) cuts.push(us) }
      }
      stdout = stdout.slice(stdout.lastIndexOf('\n') + 1)
      if (stdout.length > 8192) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
      if (cuts.length > maxScenes * 500) cuts.length = maxScenes * 500
    },
  })
  if (cuts.length >= maxScenes * 500) throw new ProbeError('PROCESSING_SCENE_LIMIT')
  return sceneRanges([...new Set(cuts)].sort((a, b) => a - b), durationUs, minUs, maxScenes)
}
interface PcmLayout { dataOffset: number; dataLength: number }
/** Parse a canonical 16 kHz mono PCM WAV payload; used only for reuse of this pipeline's own audio artifact. */
function parsePcm16Mono16k(buffer: Buffer): PcmLayout {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
  let offset = 12, verified = false
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4), size = buffer.readUInt32LE(offset + 4), start = offset + 8
    if (id === 'fmt ' && start + 16 <= buffer.length) {
      if (buffer.readUInt16LE(start) !== 1) throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
      if (buffer.readUInt16LE(start + 2) !== 1 || buffer.readUInt32LE(start + 4) !== 16000 || buffer.readUInt16LE(start + 14) !== 16) throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
      verified = true
    }
    if (id === 'data') {
      if (!verified) throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
      const available = Math.min(size, buffer.length - start)
      return { dataOffset: start, dataLength: available - (available % 2) }
    }
    offset = start + size + (size % 2)
  }
  throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
}
/** Derive waveform peaks from the pipeline's already-extracted 16 kHz mono PCM artifact instead of re-decoding the source. */
async function waveformFromAudio(ctx: Context, directory: string): Promise<number[]> {
  const { rows: [artifact] } = await ctx.client.query<{ object_key: string; checksum: string; size_bytes: string; mime_type: string }>("SELECT g.object_key,g.checksum,g.size_bytes,g.mime_type FROM processing_generated_artifacts g JOIN processing_jobs j ON j.id=g.job_id WHERE g.id=$1 AND g.status='ready' AND g.kind='audio' AND j.owner_id=$2 AND j.asset_id=$3 AND j.status='completed'", [ctx.options.reuseAudioArtifactId, ctx.ownerId, ctx.assetId])
  if (!artifact || artifact.mime_type !== 'audio/wav') throw new ProbeError('PROCESSING_AUDIO_REUSE_INVALID')
  const size = Number(artifact.size_bytes)
  if (size <= 0 || size > ctx.config.tempQuotaBytes) throw new ProbeError('WORKSPACE_QUOTA_EXCEEDED')
  const path = join(directory, 'reused-audio.wav')
  const handle = await open(path, 'wx', 0o600)
  const digest = createHash('md5')
  let written = 0
  try {
    for await (const chunk of ctx.provider.readStream({ key: artifact.object_key, etag: '', expectedSize: size, signal: ctx.signal })) {
      if (ctx.signal.aborted) throw abortReason(ctx.signal)
      written += chunk.byteLength
      if (written > size) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
      digest.update(chunk)
      let offset = 0
      while (offset < chunk.length) { const result = await handle.write(chunk, offset); offset += result.bytesWritten }
    }
  } finally { await handle.close() }
  if (written !== size || digest.digest('base64') !== artifact.checksum) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
  const chunks: Buffer[] = []
  for await (const chunk of createReadStream(path)) chunks.push(chunk)
  const buffer = Buffer.concat(chunks)
  if (buffer.length !== size) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
  const layout = parsePcm16Mono16k(buffer)
  const samplesPerBucket = 1600, peaks: number[] = []
  let peak = 0, count = 0
  const end = layout.dataOffset + layout.dataLength
  for (let offset = layout.dataOffset; offset + 1 < end; offset += 2) {
    const sample = buffer.readInt16LE(offset)
    peak = Math.max(peak, Math.abs(sample / 32768))
    if (++count === samplesPerBucket) { peaks.push(Math.round(peak * 10000) / 10000); peak = 0; count = 0 }
  }
  if (count) peaks.push(Math.round(peak * 10000) / 10000)
  if (!peaks.length || peaks.length > 72000) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
  return peaks
}

export async function generateMedia(ctx: Context): Promise<GeneratedOutput> {
  if (process.getuid?.() === 0) throw new ProbeError('WORKER_ROOT_FORBIDDEN')
  const { rows: [reservation] } = await ctx.client.query<{ bytes: string }>("SELECT bytes FROM processing_generation_reservations WHERE job_id=$1 AND status='reserved'", [ctx.jobId])
  if (!reservation) throw new ProbeError('PROCESSING_RESERVATION_MISSING')
  const budget = Number(reservation.bytes)
  if (ctx.input.size <= 0 || ctx.input.size > ctx.config.maxInputBytes) throw new ProbeError('WORKSPACE_QUOTA_EXCEEDED')
  const space = await statfs(ctx.config.workspaceRoot)
  if (space.bavail * space.bsize < ctx.input.size + budget + ctx.config.minFreeBytes) throw new ProbeError('WORKSPACE_DISK_LOW', true)
  const directory = await mkdtemp(join(ctx.config.workspaceRoot, 'attempt-'))
  const controller = new AbortController()
  const abort = () => controller.abort(abortReason(ctx.signal))
  ctx.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new ProbeError('PROCESSING_TIMEOUT', true)), ctx.config.timeoutMs)
  timer.unref()
  const current: Context = { ...ctx, signal: controller.signal }
  const { maxDurationSeconds: _internal, reuseAudioArtifactId: _reuse, ...requested } = ctx.options as ProcessingInput & { maxDurationSeconds?: number; reuseAudioArtifactId?: string }
  void _internal
  void _reuse
  const publicOptions = processingInputSchema.parse(requested)
  const output: GeneratedOutput = { manifest: { version: 1, configVersion: 1, type: ctx.type, sourceAssetId: ctx.assetId, source: { durationUs: 0, streams: [], videoCodec: null, audioCodec: null, selectedAudioStreamIndex: null, selectedAudioStartUs: null }, config: publicOptions, durationUs: 0, partial: false, artifacts: [] }, objects: [] }
  try {
    if (ctx.signal.aborted) abort()
    // One integrity-verified, owner-scoped source copy is shared by every stage of the pipeline.
    return await withSource(ctx.provider, ctx.input, ctx.ownerId, current.signal, ctx.config, async (source) => {
      const raw = await runSandbox(source, current.signal, ctx.config)
      const probe: ProbeMetadata = normalizeProbe(JSON.parse(raw), ctx.input.size, ctx.config)
      if (!probe.duration || probe.duration > ctx.config.maxDurationSeconds) throw new ProbeError('PROBE_DURATION_LIMIT')
      if (ctx.type !== 'audio_extract' && ctx.type !== 'waveform_generate' && !probe.videoCodec) throw new ProbeError('PROCESSING_VIDEO_REQUIRED')
      if ((ctx.type === 'audio_extract' || ctx.type === 'waveform_generate') && !probe.audioCodec) throw new ProbeError('PROCESSING_AUDIO_REQUIRED')
      const durationUs = boundedUs(probe.duration)
      const videoStartUs = boundedUs(probe.streams.find((stream) => stream.type === 'video')?.startTime ?? 0)
      const selectedAudio = ctx.options.audioStreamIndex === undefined ? probe.streams.find((stream) => stream.type === 'audio') : probe.streams.find((stream) => stream.type === 'audio' && stream.index === ctx.options.audioStreamIndex)
      if (ctx.options.audioStreamIndex !== undefined && !selectedAudio) throw new ProbeError('PROCESSING_AUDIO_STREAM_INVALID')
      const selectedAudioMap = selectedAudio ? `0:${selectedAudio.index}` : null
      output.manifest.durationUs = durationUs
      output.manifest.source = { durationUs, streams: probe.streams, videoCodec: probe.videoCodec, audioCodec: probe.audioCodec, selectedAudioStreamIndex: selectedAudio?.index ?? null, selectedAudioStartUs: selectedAudio?.startTime === null || selectedAudio?.startTime === undefined ? null : boundedUs(selectedAudio.startTime) }
      if (ctx.type === 'scene_detect') {
        output.manifest.scenes = await detectScenes(current, source, directory, durationUs, videoStartUs)
      } else if (ctx.type === 'keyframe_extract' || ctx.type === 'thumbnail_generate') {
        const count = ctx.type === 'thumbnail_generate' ? 1 : ctx.options.frameCount ?? 12
        if (count * MiB > budget) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
        const scenes = ctx.type === 'keyframe_extract' ? await detectScenes(current, source, directory, durationUs, videoStartUs) : []
        const times = ctx.type === 'thumbnail_generate'
          ? [ctx.options.timeUs ?? Math.min(Math.floor(durationUs / 2), durationUs - 1)]
          : scenes.length >= count
            ? Array.from({ length: count }, (_, index) => { const scene = scenes[Math.floor(index * scenes.length / count)]; return Math.min(durationUs - 1, Math.floor((scene.startUs + scene.endUs) / 2)) })
            : Array.from({ length: count }, (_, index) => { const scene = scenes[index % scenes.length]; const cycle = Math.floor(index / scenes.length); const total = Math.ceil((count - index % scenes.length) / scenes.length); return Math.min(durationUs - 1, Math.floor(scene.startUs + (scene.endUs - scene.startUs) * (cycle + 0.5) / total)) })
        if (ctx.type === 'keyframe_extract') output.manifest.scenes = scenes
        output.manifest.frames = []
        for (const [index, timeUs] of times.entries()) {
          const path = `/out/frame-${index}.jpg`
          const seek = (timeUs / 1e6).toFixed(6)
          const render = () => execute(current, source, directory, ['-ss', seek, '-i', '/input', '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=768:768:force_original_aspect_ratio=decrease', '-q:v', '4', '-fs', String(MiB), '-f', 'image2', path])
          await render()
          // A seek at or beyond the last frame produces no output. Retry half a second earlier rather
          // than failing the stage: short fixtures and end-of-file seeks are legitimate.
          let produced = true
          try { await stat(join(directory, `frame-${index}.jpg`)) } catch { produced = false }
          if (!produced && timeUs > 500_000) {
            await execute(current, source, directory, ['-ss', ((timeUs - 500_000) / 1e6).toFixed(6), '-i', '/input', '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=768:768:force_original_aspect_ratio=decrease', '-q:v', '4', '-fs', String(MiB), '-f', 'image2', path])
          }
          const artifact = await generated(current, output, join(directory, `frame-${index}.jpg`), ctx.type === 'thumbnail_generate' ? 'thumbnail' : 'keyframe', index, 'image/jpeg', { timeUs }, budget)
          output.manifest.frames.push({ timeUs, artifactId: artifact.id, sceneId: output.manifest.scenes?.find((scene) => timeUs >= scene.startUs && timeUs < scene.endUs)?.id ?? null })
          current.onProgress?.((index + 1) / times.length)
        }
      } else if (ctx.type === 'audio_extract') {
        await execute(current, source, directory, ['-i', '/input', '-map', selectedAudioMap!, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-fs', String(budget), '-f', 'wav', '/out/audio.wav'], { totalUs: durationUs })
        const audioFile = join(directory, 'audio.wav')
        const audioSize = (await stat(audioFile)).size
        const verifiedAudio = normalizeProbe(JSON.parse(await runSandbox(audioFile, current.signal, ctx.config)), audioSize, ctx.config)
        if (verifiedAudio.audioCodec !== 'pcm_s16le' || verifiedAudio.sampleRate !== 16000 || verifiedAudio.channels !== 1 || !verifiedAudio.duration || verifiedAudio.duration > probe.duration * 1.25 + 0.5) throw new ProbeError('PROCESSING_OUTPUT_INVALID')
        await generated(current, output, audioFile, 'audio', 0, 'audio/wav', { sampleRate: 16000, channels: 1, selectedAudioStreamIndex: selectedAudio!.index, sourceStartUs: output.manifest.source.selectedAudioStartUs, durationUs: boundedUs(verifiedAudio.duration) }, budget)
      } else if (ctx.type === 'waveform_generate') {
        const samplesPerBucket = 1600
        let peaks: number[] | null = null
        if (ctx.options.reuseAudioArtifactId) peaks = await waveformFromAudio(current, directory).catch((error: unknown) => { if (error instanceof ProbeError && ['PROCESSING_AUDIO_REUSE_INVALID', 'STORAGE_INTEGRITY_FAILED'].includes(error.code)) return null; throw error })
        if (!peaks) {
          const decoded: number[] = []
          let leftover: number | null = null, peak = 0, count = 0
          await execute(current, source, directory, ['-i', '/input', '-map', selectedAudioMap!, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], {
            totalUs: durationUs,
            onStdout: (chunk) => {
              let index = 0
              if (leftover !== null && chunk.length) { const sample = (leftover | chunk[index++] << 8); peak = Math.max(peak, Math.abs((sample << 16 >> 16) / 32768)); if (++count === samplesPerBucket) { decoded.push(Math.round(peak * 10000) / 10000); peak = 0; count = 0 } leftover = null }
              for (; index + 1 < chunk.length; index += 2) {
                peak = Math.max(peak, Math.abs(chunk.readInt16LE(index) / 32768))
                if (++count === samplesPerBucket) { decoded.push(Math.round(peak * 10000) / 10000); peak = 0; count = 0 }
              }
              if (index < chunk.length) leftover = chunk[index]
              if (decoded.length > 72000) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
            },
          })
          if (leftover !== null) throw new ProbeError('PROCESSING_INVALID_MEDIA')
          if (count) decoded.push(Math.round(peak * 10000) / 10000)
          peaks = decoded
        }
        if (!peaks.length) throw new ProbeError('PROCESSING_INVALID_MEDIA')
        if (peaks.length > 72000) throw new ProbeError('PROCESSING_OUTPUT_LIMIT')
        output.manifest.waveform = { sampleRate: 16000, samplesPerBucket, peaks }
      } else {
        const audio = selectedAudioMap ? ['-map', selectedAudioMap, '-c:a', 'aac', '-b:a', '96k'] : ['-an']
        const filters = ['scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2', ...(probe.frameRate && probe.frameRate > 30 ? ['fps=30'] : [])].join(',')
        await execute(current, source, directory, ['-i', '/input', '-map', '0:v:0', ...audio, '-vf', filters, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-fs', String(budget), '-f', 'mp4', '/out/proxy.mp4'], { totalUs: durationUs })
        const verified = normalizeProbe(JSON.parse(await runSandbox(join(directory, 'proxy.mp4'), current.signal, ctx.config)), (await stat(join(directory, 'proxy.mp4'))).size, ctx.config)
        if (verified.videoCodec !== 'h264' || (probe.audioCodec && verified.audioCodec !== 'aac') || (verified.width ?? 0) > 1280 || (verified.height ?? 0) > 720 || (verified.frameRate ?? Infinity) > 30.01 || !verified.duration || verified.duration < probe.duration * 0.9) throw new ProbeError('PROCESSING_OUTPUT_INVALID')
        await generated(current, output, join(directory, 'proxy.mp4'), 'proxy', 0, 'video/mp4', { width: verified.width, height: verified.height, frameRate: verified.frameRate, audioCodec: verified.audioCodec, durationUs: boundedUs(verified.duration), selectedAudioStreamIndex: selectedAudio?.index ?? null }, budget)
      }
      if (current.signal.aborted) throw abortReason(current.signal)
      return output
    })
  } catch (error) {
    if (current.signal.aborted) throw abortReason(current.signal)
    if (error instanceof ProbeError) throw error
    if (error instanceof StorageError) throw new ProbeError(error.code === 'STORAGE_UNAVAILABLE' ? 'STORAGE_UNAVAILABLE' : 'STORAGE_INTEGRITY_FAILED', error.code === 'STORAGE_UNAVAILABLE')
    throw new ProbeError('PROCESSING_INTERNAL', true)
  } finally {
    clearTimeout(timer)
    ctx.signal.removeEventListener('abort', abort)
    await rm(directory, { recursive: true, force: true })
  }
}
