import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export type IntelligenceFixture = 'cuts' | 'fade' | 'vfr' | 'rotated' | 'silent' | 'multi' | 'long' | 'audio'
export interface GeneratedIntelligenceFixtures {
  directory: string
  bytes(name: IntelligenceFixture): Promise<Buffer>
  path(name: IntelligenceFixture): string
  close(): Promise<void>
}
export async function generateIntelligenceFixtures(): Promise<GeneratedIntelligenceFixtures> {
  const directory = await mkdtemp(join(tmpdir(), 'capdub-intelligence-'))
  const run = (name: IntelligenceFixture, args: string[]) => exec('/usr/bin/ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args, '-threads', '2', join(directory, `${name}.${name === 'audio' ? 'wav' : 'mp4'}`)])
  try {
    const colors = (color: string, duration: number, rate = 12) => ['-f', 'lavfi', '-i', `color=c=${color}:s=96x64:r=${rate}:d=${duration}`]
    await run('cuts', [...colors('red', 1.2), ...colors('blue', 1.2), ...colors('green', 1.2), '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-c:v', 'mpeg4', '-q:v', '3'])
    await run('fade', [...colors('red', 3), '-vf', 'fade=t=out:st=0.7:d=0.8,fade=t=in:st=1.5:d=0.8', '-c:v', 'mpeg4'])
    await run('vfr', [...colors('blue', 2, 20), '-vf', "select='not(mod(n,3))+not(mod(n,5))'", '-fps_mode', 'vfr', '-c:v', 'mpeg4'])
    await run('silent', [...colors('green', 1.5), '-c:v', 'mpeg4'])
    await run('multi', [...colors('blue', 2), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac'])
    await run('long', [...colors('red', 31, 4), '-c:v', 'mpeg4'])
    await run('audio', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'pcm_s16le'])
    // The track-header display matrix is real MP4 rotation metadata, not a forged probe response.
    const rotated = Buffer.from(await readFile(join(directory, 'silent.mp4')))
    const header = rotated.indexOf(Buffer.from('tkhd')) - 4
    if (header < 0 || rotated[header + 8] !== 0) throw new Error('Expected version-zero MP4 track header')
    ;[0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824].forEach((value, index) => rotated.writeInt32BE(value, header + 48 + index * 4))
    await writeFile(join(directory, 'rotated.mp4'), rotated)
    return {
      directory,
      bytes: async (name: IntelligenceFixture) => readFile(join(directory, `${name}.${name === 'audio' ? 'wav' : 'mp4'}`)),
      path: (name: IntelligenceFixture) => join(directory, `${name}.${name === 'audio' ? 'wav' : 'mp4'}`),
      close: () => rm(directory, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
