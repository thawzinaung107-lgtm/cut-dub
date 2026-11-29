#!/usr/bin/env node
/**
 * Generate controlled benchmark fixtures with FFmpeg lavfi sources only.
 * No licensed or customer media is used; every fixture is synthetic and reproducible.
 */
import { execFile } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const output = process.argv[2] ?? '/tmp/capdub-bench'
const requested = (process.argv[3] ?? '30s').split(',')

// testsrc2 gives real motion so scene detection and proxies do genuine work.
const plans = {
  '30s': { seconds: 30, width: 1280, height: 720, rate: 30, audio: true },
  '5m': { seconds: 300, width: 1280, height: 720, rate: 30, audio: true },
  '15m': { seconds: 900, width: 1280, height: 720, rate: 30, audio: true },
  '30s-1080p': { seconds: 30, width: 1920, height: 1080, rate: 30, audio: true },
}

await mkdir(output, { recursive: true })
const results = []
for (const name of requested) {
  const plan = plans[name]
  if (!plan) throw new Error(`Unknown fixture plan: ${name}`)
  const path = join(output, `${name}.mp4`)
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${plan.width}x${plan.height}:rate=${plan.rate}:duration=${plan.seconds}`]
  if (plan.audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${plan.seconds}`)
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-g', String(plan.rate * 4))
  if (plan.audio) args.push('-c:a', 'aac', '-b:a', '128k', '-shortest')
  args.push('-threads', '2', path)
  const started = Date.now()
  await exec('/usr/bin/ffmpeg', args, { maxBuffer: 8 * 1024 * 1024 })
  const { stdout } = await exec('/usr/bin/ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path])
  const probe = JSON.parse(stdout)
  const video = probe.streams.find((stream) => stream.codec_type === 'video')
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio')
  results.push({
    name, path, bytes: (await stat(path)).size, generationMs: Date.now() - started,
    container: probe.format.format_name, durationSeconds: Number(probe.format.duration),
    video: video ? { codec: video.codec_name, width: video.width, height: video.height, frameRate: video.avg_frame_rate } : null,
    audio: audio ? { codec: audio.codec_name, sampleRate: Number(audio.sample_rate), channels: audio.channels } : null,
  })
}
console.log(JSON.stringify(results, null, 2))
