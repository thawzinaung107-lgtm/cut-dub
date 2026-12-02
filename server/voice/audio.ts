import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { VoiceArtifact, VoicePlacement } from '../../shared/voice.js'
import { getObjectStorage, type GeneratedUpload, type ObjectStorage } from '../storage/index.js'
import { getProcessingConfig } from '../processing/config.js'
import { normalizeProbe } from '../processing/probe.js'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const sampleRate = 48_000
const bytesPerFrame = 2
const allowedMime: Record<string, true> = { 'audio/wav': true, 'audio/x-wav': true, 'audio/mpeg': true, 'audio/mp3': true, 'audio/aac': true, 'audio/ogg': true, 'audio/flac': true, 'audio/mp4': true, 'application/octet-stream': true }
export interface VoiceAudioConfig {
  workspaceRoot: string; ffmpeg: string; ffprobe: string; timeoutMs: number; killGraceMs: number
  maxInputBytes: number; maxOutputBytes: number; maxTempBytes: number; maxDurationSeconds: number; maxAssemblyDurationSeconds: number; maxLines: number
  targetLufs: number; truePeakDb: number
}
export function getVoiceAudioConfig(env: NodeJS.ProcessEnv = process.env): VoiceAudioConfig {
  return {
    workspaceRoot: env.VOICE_WORKSPACE_ROOT ?? join(repoRoot, 'var/voice-work'), ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe',
    timeoutMs: 120_000, killGraceMs: 500, maxInputBytes: 64 * 1024 ** 2, maxOutputBytes: 768 * 1024 ** 2, maxTempBytes: 2 * 1024 ** 3,
    maxDurationSeconds: 600, maxAssemblyDurationSeconds: 7200, maxLines: 1000,
    targetLufs: Number(env.VOICE_TARGET_LUFS ?? -16), truePeakDb: Number(env.VOICE_TRUE_PEAK_DB ?? -1),
  }
}
export type VoiceAudioErrorCode = 'VOICE_PROBE_FAILED' | 'VOICE_NORMALIZATION_FAILED' | 'VOICE_ASSEMBLY_FAILED' | 'VOICE_STORAGE_FAILED' | 'VOICE_CONFIG_INVALID'
/** Uploaded raw audio survives every later failure, including a failed probe (durationUs is then 0). */
export class VoiceAudioError extends Error {
  constructor(public readonly code: VoiceAudioErrorCode, public readonly raw?: VoiceArtifact) { super(code); this.name = 'VoiceAudioError' }
}
interface AudioContext { storage: ObjectStorage; config: VoiceAudioConfig; signal: AbortSignal; directory: string }
interface CommonInput { ownerId: string; runId: string; signal?: AbortSignal; storage?: ObjectStorage; config?: Partial<VoiceAudioConfig> }

async function context(input: CommonInput): Promise<AudioContext> {
  const config = { ...getVoiceAudioConfig(), ...input.config }
  const workspace = resolve(config.workspaceRoot)
  const withinVar = relative(join(repoRoot, 'var'), workspace)
  if (withinVar.startsWith('..') || withinVar === '' || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.ownerId) || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.runId) || !Number.isFinite(config.targetLufs) || config.targetLufs < -70 || config.targetLufs > -5 || !Number.isFinite(config.truePeakDb) || config.truePeakDb < -9 || config.truePeakDb > 0) throw new VoiceAudioError('VOICE_CONFIG_INVALID')
  for (const value of [config.timeoutMs, config.killGraceMs, config.maxInputBytes, config.maxOutputBytes, config.maxTempBytes, config.maxDurationSeconds, config.maxAssemblyDurationSeconds, config.maxLines]) if (!Number.isSafeInteger(value) || value <= 0) throw new VoiceAudioError('VOICE_CONFIG_INVALID')
  const storage = input.storage ?? getObjectStorage()
  if (!storage?.putGenerated) throw new VoiceAudioError('VOICE_STORAGE_FAILED')
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  const info = await lstat(workspace)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new VoiceAudioError('VOICE_CONFIG_INVALID')
  if (relative(join(repoRoot, 'var'), await realpath(workspace)).startsWith('..')) throw new VoiceAudioError('VOICE_CONFIG_INVALID')
  const signal = input.signal ?? new AbortController().signal
  signal.throwIfAborted()
  return { storage, config, signal, directory: await mkdtemp(join(workspace, 'audio-')) }
}

/** No shell, network protocols, unbounded logs, descendants, or unbounded output file. */
async function execute(ctx: AudioContext, executable: string, args: string[], code: VoiceAudioErrorCode): Promise<string> {
  ctx.signal.throwIfAborted()
  const { promise, resolve: resolveResult, reject } = Promise.withResolvers<string>()
  const child = spawn('/usr/bin/prlimit', ['--as=1610612736', '--cpu=120', '--nofile=64', '--nproc=256', '--core=0', `--fsize=${ctx.config.maxOutputBytes}`, '--', executable, ...args], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd: ctx.directory, env: { PATH: '/usr/bin', LANG: 'C', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '2' } })
  let failure: unknown, bytes = 0
  const chunks: Buffer[] = []
  let killer: NodeJS.Timeout | undefined
  const kill = (signal: NodeJS.Signals) => { if (child.pid) { try { process.kill(-child.pid, signal) } catch { /* already reaped */ } } }
  const stop = (error: unknown) => {
    if (failure) return
    failure = error
    kill('SIGTERM')
    killer = setTimeout(() => kill('SIGKILL'), ctx.config.killGraceMs)
    killer.unref()
  }
  const abort = () => stop(ctx.signal.reason ?? new VoiceAudioError(code))
  ctx.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop(new VoiceAudioError(code)), ctx.config.timeoutMs)
  timer.unref()
  if (ctx.signal.aborted) abort()
  child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) stop(new VoiceAudioError(code)); else chunks.push(chunk) })
  child.stderr.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) stop(new VoiceAudioError(code)) })
  child.on('error', () => stop(new VoiceAudioError(code)))
  child.on('close', (status) => {
    clearTimeout(timer); clearTimeout(killer); ctx.signal.removeEventListener('abort', abort)
    if (failure) reject(failure)
    else if (status !== 0) reject(new VoiceAudioError(code))
    else resolveResult(Buffer.concat(chunks).toString('utf8'))
  })
  return promise
}
const ffmpegBase = ['-hide_banner', '-nostdin', '-v', 'error', '-threads', '2', '-filter_threads', '2', '-filter_complex_threads', '2', '-max_alloc', '268435456', '-y']
async function probe(ctx: AudioContext, path: string, limitSeconds: number, normalized = false): Promise<number> {
  try {
    const output = await execute(ctx, ctx.config.ffprobe, ['-v', 'error', '-threads', '2', '-max_alloc', '268435456', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav,mp3,aac,ogg,flac,mov,matroska,webm', '-probesize', '8388608', '-analyzeduration', '10000000', '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,duration,sample_rate,channels', '-of', 'json', path], 'VOICE_PROBE_FAILED')
    const metadata = normalizeProbe(JSON.parse(output), (await stat(path)).size, { ...getProcessingConfig(), maxDurationSeconds: limitSeconds })
    const durationUs = Math.round((metadata.duration ?? 0) * 1_000_000)
    if (normalized && (metadata.audioCodec !== 'pcm_s16le' || metadata.sampleRate !== sampleRate || metadata.channels !== 1)) throw new VoiceAudioError('VOICE_PROBE_FAILED')
    if (!metadata.audioCodec || metadata.videoCodec || metadata.streams.length !== 1 || !Number.isSafeInteger(durationUs) || durationUs <= 0) throw new VoiceAudioError('VOICE_PROBE_FAILED')
    return durationUs
  } catch (error) { if (ctx.signal.aborted) ctx.signal.throwIfAborted(); throw error instanceof VoiceAudioError ? error : new VoiceAudioError('VOICE_PROBE_FAILED') }
}

async function upload(ctx: AudioContext, path: string, input: { ownerId: string; runId: string; slot: string; mime: string; durationUs: number; synthetic: boolean }): Promise<VoiceArtifact> {
  const info = await stat(path)
  if (!info.isFile() || info.size <= 0 || info.size >= ctx.config.maxOutputBytes) throw new VoiceAudioError('VOICE_STORAGE_FAILED')
  const sha = createHash('sha256'), md5 = createHash('md5')
  for await (const chunk of createReadStream(path)) { ctx.signal.throwIfAborted(); sha.update(chunk); md5.update(chunk) }
  const id = randomUUID(), key = `final/${input.ownerId}/voice/${input.runId}/${input.slot}/${id}`
  try {
    const stored = await ctx.storage.putGenerated!({ key, source: createReadStream(path), size: info.size, mimeType: input.mime as GeneratedUpload['mimeType'], checksum: md5.digest('base64'), signal: ctx.signal })
    return { id, key, etag: stored.etag, checksum: sha.digest('hex'), size: info.size, mime: input.mime, durationUs: input.durationUs, synthetic: input.synthetic }
  } catch { if (ctx.signal.aborted) ctx.signal.throwIfAborted(); throw new VoiceAudioError('VOICE_STORAGE_FAILED') }
}

async function download(ctx: AudioContext, artifact: VoiceArtifact, ownerId: string, runId: string, path: string): Promise<void> {
  if (!artifact.key.startsWith(`final/${ownerId}/voice/${runId}/`) || !/^[a-f0-9]{64}$/.test(artifact.checksum) || !Number.isSafeInteger(artifact.size) || artifact.size <= 0 || artifact.size > ctx.config.maxOutputBytes) throw new VoiceAudioError('VOICE_STORAGE_FAILED')
  const file = await open(path, 'wx', 0o600)
  let size = 0
  const digest = createHash('sha256')
  try {
    for await (const chunk of ctx.storage.readStream({ key: artifact.key, etag: artifact.etag, expectedSize: artifact.size, signal: ctx.signal })) {
      ctx.signal.throwIfAborted(); size += chunk.length
      if (size > artifact.size) throw new VoiceAudioError('VOICE_STORAGE_FAILED')
      digest.update(chunk)
      await file.writeFile(chunk)
    }
    if (size !== artifact.size || digest.digest('hex') !== artifact.checksum) throw new VoiceAudioError('VOICE_STORAGE_FAILED')
  } catch { if (ctx.signal.aborted) ctx.signal.throwIfAborted(); throw new VoiceAudioError('VOICE_STORAGE_FAILED') }
  finally { await file.close() }
}

export interface ProcessVoiceAudioInput extends CommonInput {
  audio: Uint8Array; mimeType: string; unitId: string; synthetic: boolean
  raw?: VoiceArtifact
  onRaw?: (artifact: VoiceArtifact) => Promise<void>
}
/** Persist/probe raw first; callers fence onRaw durably before local normalization starts. */
export async function processVoiceAudio(input: ProcessVoiceAudioInput): Promise<{ raw: VoiceArtifact; normalized: VoiceArtifact }> {
  const ctx = await context(input)
  let raw = input.raw
  try {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(input.unitId) || !Object.hasOwn(allowedMime, input.mimeType)) throw new VoiceAudioError('VOICE_CONFIG_INVALID')
    const source = join(ctx.directory, 'raw')
    if (raw) {
      if (raw.size > ctx.config.maxInputBytes) throw new VoiceAudioError('VOICE_PROBE_FAILED')
      await download(ctx, raw, input.ownerId, input.runId, source)
    }
    else {
      if (!input.audio.byteLength || input.audio.byteLength > Math.min(ctx.config.maxInputBytes, ctx.config.maxTempBytes)) throw new VoiceAudioError('VOICE_PROBE_FAILED')
      await writeFile(source, input.audio, { mode: 0o600, flag: 'wx' })
      raw = await upload(ctx, source, { ...input, slot: input.unitId, mime: input.mimeType, durationUs: 0 })
    }
    raw = { ...raw, durationUs: await probe(ctx, source, ctx.config.maxDurationSeconds) }
    await input.onRaw?.(raw)
    if (raw.size + Math.ceil(raw.durationUs * sampleRate / 1_000_000) * bytesPerFrame + 65536 > ctx.config.maxTempBytes) throw new VoiceAudioError('VOICE_NORMALIZATION_FAILED')
    const normalizedPath = join(ctx.directory, 'normalized.wav')
    await execute(ctx, ctx.config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav,mp3,aac,ogg,flac,mov,matroska,webm', '-i', source, '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', `loudnorm=I=${ctx.config.targetLufs}:TP=${ctx.config.truePeakDb}:LRA=11`, '-ar', String(sampleRate), '-ac', '1', '-c:a', 'pcm_s16le', '-map_metadata', '-1', '-f', 'wav', normalizedPath], 'VOICE_NORMALIZATION_FAILED')
    const durationUs = await probe(ctx, normalizedPath, ctx.config.maxDurationSeconds, true)
    const normalized = await upload(ctx, normalizedPath, { ...input, slot: input.unitId, mime: 'audio/wav', durationUs })
    return { raw, normalized }
  } catch (error) {
    throw new VoiceAudioError(error instanceof VoiceAudioError ? error.code : 'VOICE_NORMALIZATION_FAILED', raw)
  } finally { await rm(ctx.directory, { recursive: true, force: true }) }
}

async function silence(ctx: AudioContext, path: string, frames: number): Promise<void> {
  const bytes = frames * bytesPerFrame
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(bytes + 36, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * bytesPerFrame, 28)
  header.writeUInt16LE(bytesPerFrame, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(bytes, 40)
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(header)
    const zeros = Buffer.alloc(Math.min(bytes, 64 * 1024))
    for (let remaining = bytes; remaining > 0; remaining -= zeros.length) { ctx.signal.throwIfAborted(); await file.writeFile(zeros.subarray(0, Math.min(remaining, zeros.length))) }
  } finally { await file.close() }
}

export async function assembleVoiceAudio(input: CommonInput & { placements: VoicePlacement[]; artifacts: VoiceArtifact[]; version: number }): Promise<VoiceArtifact> {
  const ctx = await context(input)
  try {
    if (!Number.isSafeInteger(input.version) || input.version < 1 || !input.placements.length || input.placements.length > ctx.config.maxLines) throw new VoiceAudioError('VOICE_ASSEMBLY_FAILED')
    const artifacts = new Map(input.artifacts.map((artifact) => [artifact.id, artifact]))
    let previousEnd = 0, frames = 0, tempBytes = 0
    const files: string[] = []
    for (const [index, placement] of input.placements.entries()) {
      const artifact = artifacts.get(placement.normalizedArtifactId)
      if (!artifact || artifact.mime !== 'audio/wav' || !Number.isSafeInteger(placement.startUs) || placement.startUs < previousEnd || !Number.isSafeInteger(placement.endUs) || placement.endUs !== placement.startUs + placement.durationUs || placement.durationUs !== artifact.durationUs || placement.durationUs <= 0 || placement.endUs > ctx.config.maxAssemblyDurationSeconds * 1_000_000) throw new VoiceAudioError('VOICE_ASSEMBLY_FAILED')
      const startFrame = Math.round(placement.startUs * sampleRate / 1_000_000)
      const gapFrames = Math.max(0, startFrame - frames)
      tempBytes += artifact.size + gapFrames * bytesPerFrame + 44
      if (tempBytes > ctx.config.maxTempBytes / 2) throw new VoiceAudioError('VOICE_ASSEMBLY_FAILED')
      if (gapFrames) {
        const name = `silence-${index}.wav`
        await silence(ctx, join(ctx.directory, name), gapFrames)
        files.push(name)
      }
      const name = `line-${index}.wav`
      await download(ctx, artifact, input.ownerId, input.runId, join(ctx.directory, name))
      const durationUs = await probe(ctx, join(ctx.directory, name), ctx.config.maxDurationSeconds, true)
      if (durationUs !== artifact.durationUs) throw new VoiceAudioError('VOICE_ASSEMBLY_FAILED')
      files.push(name)
      frames += gapFrames + Math.round(placement.durationUs * sampleRate / 1_000_000)
      previousEnd = placement.endUs
    }
    const manifest = join(ctx.directory, 'concat.txt'), output = join(ctx.directory, 'combined.wav')
    await writeFile(manifest, files.map((name) => `file '${name}'\n`).join(''), { flag: 'wx', mode: 0o600 })
    await execute(ctx, ctx.config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '1', '-i', manifest, '-map', '0:a:0', '-c:a', 'copy', '-map_metadata', '-1', '-f', 'wav', output], 'VOICE_ASSEMBLY_FAILED')
    const durationUs = await probe(ctx, output, ctx.config.maxAssemblyDurationSeconds, true)
    // Measured microseconds round each PCM duration; joining never drops speech samples.
    if (Math.abs(durationUs - previousEnd) > Math.ceil(1_000_000 / sampleRate) + input.placements.length) throw new VoiceAudioError('VOICE_ASSEMBLY_FAILED')
    return await upload(ctx, output, { ...input, slot: String(input.version), mime: 'audio/wav', durationUs, synthetic: input.placements.every((placement) => placement.synthetic) })
  } catch (error) {
    if (ctx.signal.aborted) throw error
    throw new VoiceAudioError(error instanceof VoiceAudioError && error.code === 'VOICE_STORAGE_FAILED' ? error.code : 'VOICE_ASSEMBLY_FAILED')
  } finally { await rm(ctx.directory, { recursive: true, force: true }) }
}
