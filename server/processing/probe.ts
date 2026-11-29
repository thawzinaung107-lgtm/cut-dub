import { spawn } from 'node:child_process'
import { mkdir, readdir, lstat, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ObjectStorage } from '../storage/types.js'
import type { ProbeMetadata, ProbeStream } from '../../shared/processing.js'
import { getProcessingConfig, type ProcessingConfig } from './config.js'
import { withSource } from './workspace.js'

export class ProbeError extends Error {
  constructor(public readonly code: string, public readonly retryable = false) { super(code); this.name = 'ProbeError' }
}
export interface ProbeInput { key: string; etag: string; size: number; checksum: string }
const rawStreamSchema = z.object({
  index: z.number().int().nonnegative(), codec_type: z.string().optional(), codec_name: z.string().optional(),
  duration: z.string().optional(), start_time: z.string().optional(), width: z.number().optional(), height: z.number().optional(),
  avg_frame_rate: z.string().optional(), r_frame_rate: z.string().optional(), bit_rate: z.string().optional(),
  sample_rate: z.string().optional(), channels: z.number().optional(), tags: z.object({ rotate: z.string().optional() }).optional(),
  side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
})
const rawSchema = z.object({ streams: z.array(rawStreamSchema).max(128), format: z.object({ format_name: z.string().optional(), duration: z.string().optional(), bit_rate: z.string().optional() }).optional() })
function positive(value: unknown, zero = false) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const number = Number(value)
  return Number.isFinite(number) && (zero ? number >= 0 : number > 0) ? number : null
}
function rational(value: string | undefined) {
  if (!value || !/^\d+\/\d+$/.test(value)) return null
  const [numerator, denominator] = value.split('/').map(Number)
  return denominator > 0 && numerator >= 0 ? value : null
}
function rate(value: string | null) {
  if (!value) return null
  const [a, b] = value.split('/').map(Number)
  return a / b || null
}
function label(value: string | undefined) { return value && /^[a-zA-Z0-9_,.-]{1,128}$/.test(value) ? value : null }
export function normalizeProbe(raw: unknown, size: number, config: ProcessingConfig = getProcessingConfig()): ProbeMetadata {
  const parsed = rawSchema.safeParse(raw)
  if (!parsed.success) throw new ProbeError('PROBE_OUTPUT_INVALID')
  const streams: ProbeStream[] = parsed.data.streams.map((stream) => {
    const rotation = stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? Number(stream.tags?.rotate)
    const avgFrameRate = rational(stream.avg_frame_rate), realFrameRate = rational(stream.r_frame_rate)
    return { index: stream.index, type: label(stream.codec_type), codec: label(stream.codec_name), duration: positive(stream.duration, true), startTime: positive(stream.start_time, true), width: positive(stream.width), height: positive(stream.height), frameRate: rate(avgFrameRate) ?? rate(realFrameRate), avgFrameRate, realFrameRate, bitrate: positive(stream.bit_rate), sampleRate: positive(stream.sample_rate), channels: positive(stream.channels), rotation: Number.isFinite(rotation) ? rotation : null }
  })
  const video = streams.find((stream) => stream.type === 'video'), audio = streams.find((stream) => stream.type === 'audio')
  if (!video && !audio) throw new ProbeError('PROBE_UNSUPPORTED')
  if (streams.some((stream) => (stream.type === 'video' || stream.type === 'audio') && (!stream.codec || stream.codec === 'unknown'))) throw new ProbeError('PROBE_UNSUPPORTED_CODEC')
  const durations = streams.flatMap((stream) => stream.duration === null ? [] : [stream.duration])
  const formatDuration = positive(parsed.data.format?.duration, true)
  if (formatDuration !== null) durations.push(formatDuration)
  const duration = durations.length ? Math.max(...durations) : null
  if (video && duration === null) throw new ProbeError('PROBE_DURATION_UNKNOWN')
  if (duration !== null && duration > config.maxDurationSeconds) throw new ProbeError('PROBE_DURATION_LIMIT')
  return { format: label(parsed.data.format?.format_name), duration, size, videoCodec: video?.codec ?? null, audioCodec: audio?.codec ?? null, width: video?.width ?? null, height: video?.height ?? null, frameRate: video?.frameRate ?? null, bitrate: positive(parsed.data.format?.bit_rate), sampleRate: audio?.sampleRate ?? null, channels: audio?.channels ?? null, rotation: video?.rotation ?? null, streams }
}
function abortError(signal: AbortSignal): ProbeError {
  return signal.reason instanceof ProbeError ? signal.reason : new ProbeError('PROCESSING_CANCELLED')
}
export async function prepareWorkspace(config: ProcessingConfig = getProcessingConfig()) {
  await mkdir(config.workspaceRoot, { recursive: true, mode: 0o700 })
  const stat = await lstat(config.workspaceRoot)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new ProbeError('WORKSPACE_UNSAFE')
  // Called only while holding the global DB worker lock: all matching directories are abandoned attempts.
  for (const name of await readdir(config.workspaceRoot)) {
    if (/^attempt-[a-zA-Z0-9]+$/.test(name)) await rm(join(config.workspaceRoot, name), { force: true, recursive: true })
  }
}
export function sandboxArguments(input: string | null, config: ProcessingConfig) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--ro-bind', '/etc/alternatives', '/etc/alternatives', '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--setenv', 'PATH', '/usr/bin', '--setenv', 'OPENBLAS_NUM_THREADS', '1', '--setenv', 'OMP_NUM_THREADS', '2', '--chdir', '/tmp']
  if (input) args.push('--ro-bind', input, '/input')
  args.push('--', config.ffprobe)
  if (!input) return [...args, '-version']
  return [...args, '-v', 'error', '-threads', '2', '-max_alloc', '268435456', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,mp3,wav,png_pipe,jpeg_pipe,webp_pipe', '-probesize', '8388608', '-analyzeduration', '10000000', '-show_entries', 'format=format_name,duration,bit_rate:stream=index,codec_type,codec_name,duration,start_time,width,height,avg_frame_rate,r_frame_rate,bit_rate,sample_rate,channels:stream_tags=rotate:stream_side_data=rotation', '-print_format', 'json', '/input']
}
export async function runSandbox(input: string | null, signal: AbortSignal, config: ProcessingConfig) {
  if (signal.aborted) throw abortError(signal)
  const { promise, resolve, reject } = Promise.withResolvers<string>()
    const child = spawn('/usr/bin/prlimit', ['--as=1610612736', '--cpu=60', '--nofile=64', '--nproc=256', '--core=0', '--', config.sandbox, ...sandboxArguments(input, config)], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { PATH: '/usr/bin', LANG: 'C' } })
    const chunks: Buffer[] = []
    let bytes = 0, error: ProbeError | null = null
    let killTimer: NodeJS.Timeout | undefined
    function kill(sig: NodeJS.Signals) {
      if (child.pid) { try { process.kill(-child.pid, sig) } catch { /* already reaped */ } }
    }
    function stop(reason: ProbeError) {
      if (error) return
      error = reason
      kill('SIGTERM')
      killTimer = setTimeout(() => kill('SIGKILL'), config.killGraceMs)
      killTimer.unref()
    }
    const abort = () => stop(abortError(signal))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > config.maxOutputBytes) stop(new ProbeError('PROBE_OUTPUT_LIMIT'))
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > config.maxOutputBytes) stop(new ProbeError('PROBE_OUTPUT_LIMIT'))
    })
    child.on('error', () => { error = new ProbeError('SANDBOX_UNAVAILABLE') })
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort)
      clearTimeout(killTimer)
      if (error) reject(error)
      else if (code !== 0) reject(new ProbeError(input ? 'PROBE_INVALID_MEDIA' : 'SANDBOX_UNAVAILABLE'))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
  return promise
}
export async function probeMedia(provider: ObjectStorage, input: ProbeInput, signal: AbortSignal, config: ProcessingConfig = getProcessingConfig(), ownerId = 'anonymous'): Promise<ProbeMetadata> {
  if (process.getuid?.() === 0) throw new ProbeError('WORKER_ROOT_FORBIDDEN')
  if (!Number.isSafeInteger(input.size) || input.size <= 0 || input.size > config.maxInputBytes) throw new ProbeError('PROCESSING_INPUT_TOO_LARGE')
  if (input.size > config.tempQuotaBytes) throw new ProbeError('WORKSPACE_QUOTA_EXCEEDED', true)
  const space = await statfs(config.workspaceRoot)
  if (space.bavail * space.bsize < input.size + config.minFreeBytes) throw new ProbeError('WORKSPACE_DISK_LOW', true)
  const controller = new AbortController()
  const onAbort = () => controller.abort(abortError(signal))
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  const timer = setTimeout(() => controller.abort(new ProbeError('PROBE_TIMEOUT', true)), config.timeoutMs)
  timer.unref()
  try {
    return await withSource(provider, input, ownerId, controller.signal, config, async (file) => {
      const output = await runSandbox(file, controller.signal, config)
      let raw: unknown
      try { raw = JSON.parse(output) } catch { throw new ProbeError('PROBE_OUTPUT_INVALID') }
      return normalizeProbe(raw, input.size, config)
    })
  } catch (error) {
    if (controller.signal.aborted) throw abortError(controller.signal)
    if (error instanceof ProbeError) throw error
    throw new ProbeError('STORAGE_UNAVAILABLE', true)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}
