import { deflateSync } from 'node:zlib'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// The original 160x90 VP8/WebM was recorded from a generated browser canvas.
// A valid EBML Void keeps a 65 MiB multipart fixture playable without video tools.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
await mkdir(resolve(root, 'var/phase2d-fixtures'), { recursive: true })
const audioPath = resolve(root, 'var/phase2d-fixtures/tone.wav')
const sampleRate = 8000, sampleCount = sampleRate
const audio = Buffer.alloc(44 + sampleCount * 2)
audio.write('RIFF', 0); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8)
audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22)
audio.writeUInt32LE(sampleRate, 24); audio.writeUInt32LE(sampleRate * 2, 28)
audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(sampleCount * 2, 40)
for (let sample = 0; sample < sampleCount; sample++) audio.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * sample / sampleRate) * 5000), 44 + sample * 2)
await writeFile(audioPath, audio)

const crc32 = (bytes) => {
  let value = 0xffffffff
  for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0) }
  return (value ^ 0xffffffff) >>> 0
}
const pngChunk = (name, data) => {
  const type = Buffer.from(name), chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length, 0); type.copy(chunk, 4); data.copy(chunk, 8); chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  return chunk
}
const imageWidth = 96, imageHeight = 64, scanline = Buffer.alloc((imageWidth * 4 + 1) * imageHeight)
for (let y = 0; y < imageHeight; y++) for (let x = 0; x < imageWidth; x++) {
  const offset = y * (imageWidth * 4 + 1) + 1 + x * 4, ink = x >= 20 && x < 76 && y >= 12 && y < 52, cyan = !ink
  scanline[offset] = cyan ? 85 : 17; scanline[offset + 1] = cyan ? 207 : 17; scanline[offset + 2] = cyan ? 247 : 17; scanline[offset + 3] = 255
}
const header = Buffer.alloc(13); header.writeUInt32BE(imageWidth, 0); header.writeUInt32BE(imageHeight, 4); header[8] = 8; header[9] = 6
const pngPath = resolve(root, 'var/phase2d-fixtures/design.png')
await writeFile(pngPath, Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(scanline)), pngChunk('IEND', Buffer.alloc(0))]))
console.log(`Generated original 1s WAV ${audio.length}B and 96x64 PNG ${scanline.length} raw pixel bytes`)
const target = resolve(root, 'var/phase2d-fixtures/multipart.webm')
const size = 65 * 1024 * 1024
const source = await readFile(resolve(root, 'tests/fixtures/playable.webm'))
const segment = source.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]))
if (segment < 0 || source[segment + 4] !== 1) throw new Error('Fixture requires an eight-byte Segment size')
source.writeBigUInt64BE((1n << 56n) | BigInt(size - segment - 12), segment + 4)
const voidHeader = Buffer.alloc(5)
voidHeader[0] = 0xec
voidHeader.writeUInt32BE(0x10000000 | (size - source.length - voidHeader.length), 1)
await mkdir(dirname(target), { recursive: true })
const output = await open(target, 'w')
try {
  await output.write(source)
  await output.write(voidHeader)
  await output.truncate(size)
} finally { await output.close() }
console.log(`Generated ${target}: ${size} bytes (65 MiB), five default multipart parts`)
