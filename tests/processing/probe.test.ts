import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getProcessingConfig } from '../../server/processing/config.js'
import { normalizeProbe, prepareWorkspace, probeMedia, runSandbox, sandboxArguments } from '../../server/processing/probe.js'
import { assertLocalTestStorage, getObjectStorage, getStorageConfig } from '../../server/storage/index.js'

const exec = promisify(execFile)
const config = getProcessingConfig()
if (process.env.NODE_ENV !== 'test' || !config.prefix.endsWith('-test')) throw new Error('Processing tests require isolated test configuration')
const storage = getStorageConfig()
if (!storage) throw new Error('Processing tests require actual local storage')
assertLocalTestStorage(storage)
const provider = getObjectStorage()!
const keys: string[] = []
let directory: string, video: Buffer, audio: Buffer
async function store(bytes: Buffer) {
  const key = `staging/${randomUUID()}/${randomUUID()}/${randomUUID()}`
  keys.push(key)
  const checksum = createHash('md5').update(bytes).digest('base64')
  const signed = await provider.signPut({ key, size: bytes.length, checksum })
  const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(bytes) })
  expect(response.ok).toBe(true)
  const head = await provider.head(key)
  return { key, checksum, etag: head!.etag, size: bytes.length }
}
beforeAll(async () => {
  if (process.getuid?.() === 0) throw new Error('Run processing integration tests as capdub-media, never root')
  await prepareWorkspace(config)
  directory = await mkdtemp(join(tmpdir(), 'capdub-probe-fixtures-'))
  await exec('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x48:r=12:d=0.25', '-c:v', 'mpeg4', '-threads', '2', join(directory, 'video.mp4')])
  await exec('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', '-threads', '2', join(directory, 'audio.wav')])
  video = await readFile(join(directory, 'video.mp4')); audio = await readFile(join(directory, 'audio.wav'))
  const rotated = Buffer.from(video)
  const tkhd = rotated.indexOf(Buffer.from('tkhd')) - 4
  if (tkhd < 0 || rotated[tkhd + 8] !== 0) throw new Error('Expected version-zero track header')
  // The tkhd matrix is signed 16.16 fixed-point for its first eight values.
  const matrix = [0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824]
  matrix.forEach((value, index) => rotated.writeInt32BE(value, tkhd + 48 + index * 4))
  await writeFile(join(directory, 'rotated.mp4'), rotated)
  await exec('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x48:r=20:d=0.6', '-vf', "select='not(mod(n,3))+not(mod(n,5))'", '-fps_mode', 'vfr', '-c:v', 'mpeg4', '-threads', '2', join(directory, 'vfr.mp4')])
  await exec('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x48:r=12:d=0.25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.25', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.25', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac', '-threads', '2', join(directory, 'multi.mp4')])
})
afterAll(async () => {
  for (const key of keys) await provider.delete(key)
  if (directory) await rm(directory, { recursive: true, force: true })
})
describe('actual sandbox ffprobe and private storage', () => {
  it('probes real seekable MP4 and audio without promoting validation safety', async () => {
    const result = await probeMedia(provider, await store(video), new AbortController().signal, config)
    expect(result).toMatchObject({ width: 64, height: 48, videoCodec: 'mpeg4', audioCodec: null, frameRate: 12, size: video.length })
    expect(result.duration).toBeCloseTo(0.25)
    expect(result.streams[0]).toMatchObject({ avgFrameRate: '12/1', realFrameRate: '12/1' })
    const sound = await probeMedia(provider, await store(audio), new AbortController().signal, config)
    expect(sound).toMatchObject({ videoCodec: null, audioCodec: 'pcm_s16le', sampleRate: 44100, channels: 1, width: null })
    expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
  })
  it('reads real rotated, variable-rate and multi-audio metadata', async () => {
    const rotated = await probeMedia(provider, await store(await readFile(join(directory, 'rotated.mp4'))), new AbortController().signal, config)
    expect(rotated.rotation).toBe(90)
    const vfr = await probeMedia(provider, await store(await readFile(join(directory, 'vfr.mp4'))), new AbortController().signal, config)
    expect(vfr.streams[0].avgFrameRate).toMatch(/^\d+\/\d+$/)
    expect(vfr.streams[0].realFrameRate).toMatch(/^\d+\/\d+$/)
    expect(vfr.streams[0].avgFrameRate).not.toBe(vfr.streams[0].realFrameRate)
    const multi = await probeMedia(provider, await store(await readFile(join(directory, 'multi.mp4'))), new AbortController().signal, config)
    expect(multi.streams.filter((stream) => stream.type === 'audio')).toHaveLength(2)
    expect(multi.audioCodec).toBe('aac')
  })
  it('rejects an actual unsupported WAV codec without guessing', async () => {
    const unsupported = Buffer.from(audio)
    unsupported.writeUInt16LE(0xffff, 20)
    await expect(probeMedia(provider, await store(unsupported), new AbortController().signal, config)).rejects.toMatchObject({ code: 'PROBE_UNSUPPORTED_CODEC' })
  })
  it('rejects corrupt and unsupported playlist/network/local-reference inputs', async () => {
    for (const bytes of [video.subarray(0, Math.floor(video.length / 2)), Buffer.from('corrupt media bytes'), Buffer.from('#EXTM3U\nhttp://127.0.0.1:3005/private\n'), Buffer.from('ffconcat version 1.0\nfile /etc/passwd\n')]) {
      await expect(probeMedia(provider, await store(bytes), new AbortController().signal, config)).rejects.toMatchObject({ code: expect.stringMatching(/^PROBE_(INVALID_MEDIA|UNSUPPORTED_CODEC)$/), retryable: false })
    }
    const args = sandboxArguments('/private/source', config)
    expect(args).toContain('--unshare-all')
    expect(args).not.toContain('http')
    expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('file')
    expect(args).not.toContain('--ro-bind-try')
  })
  it('enforces duration, disk, quota, input size and bounded output', async () => {
    const input = await store(video)
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, maxDurationSeconds: 0.1 })).rejects.toMatchObject({ code: 'PROBE_DURATION_LIMIT' })
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, minFreeBytes: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({ code: 'WORKSPACE_DISK_LOW' })
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, tempQuotaBytes: 1 })).rejects.toMatchObject({ code: 'WORKSPACE_QUOTA_EXCEEDED' })
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, maxInputBytes: 1 })).rejects.toMatchObject({ code: 'PROCESSING_INPUT_TOO_LARGE' })
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, maxOutputBytes: 1 })).rejects.toMatchObject({ code: 'PROBE_OUTPUT_LIMIT' })
  })
  it('times out and cancels actual subprocesses and removes temporary data', async () => {
    const input = await store(video)
    await expect(probeMedia(provider, input, new AbortController().signal, { ...config, timeoutMs: 1 })).rejects.toMatchObject({ code: 'PROBE_TIMEOUT' })
    const controller = new AbortController()
    const running = runSandbox(null, controller.signal, config)
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'PROCESSING_CANCELLED' })
    expect((await readdir(config.workspaceRoot)).filter((name) => name.startsWith('attempt-'))).toEqual([])
  })
  it('rejects pinned object mutations, missing storage, and checksum mismatch', async () => {
    const input = await store(audio)
    await expect(probeMedia(provider, { ...input, checksum: 'AAAAAAAAAAAAAAAAAAAAAA==' }, new AbortController().signal, config)).rejects.toMatchObject({ code: 'STORAGE_INTEGRITY_FAILED' })
    await provider.delete(input.key)
    await expect(probeMedia(provider, input, new AbortController().signal, config)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', retryable: true })
  })
  it('normalizes VFR rationals and missing fields without guessing duration', () => {
    const result = normalizeProbe({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', avg_frame_rate: '24000/1001', r_frame_rate: '30/1', side_data_list: [{ rotation: -90 }] }], format: { duration: '2.5' } }, 42, config)
    expect(result).toMatchObject({ duration: 2.5, bitrate: null, width: null, rotation: -90, streams: [{ avgFrameRate: '24000/1001', realFrameRate: '30/1' }] })
    expect(() => normalizeProbe({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }] }, 42, config)).toThrow('PROBE_DURATION_UNKNOWN')
    expect(() => normalizeProbe({ streams: [], format: {} }, 42, config)).toThrow('PROBE_UNSUPPORTED')
  })
  it('cleans abandoned private attempt directories only', async () => {
    await writeFile(join(config.workspaceRoot, 'keep'), 'unrelated')
    const abandoned = await mkdtemp(join(config.workspaceRoot, 'attempt-'))
    await writeFile(join(abandoned, 'source'), 'partial')
    await prepareWorkspace(config)
    expect(await readdir(config.workspaceRoot)).toContain('keep')
    expect(await readdir(config.workspaceRoot)).not.toContain(abandoned.split('/').pop())
    await rm(join(config.workspaceRoot, 'keep'))
  })
})
