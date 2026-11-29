/**
 * Audio slicing for one transcription chunk.
 *
 * The Phase 3C `audio_extract` stage produces exactly one canonical artifact: 16 kHz mono signed
 * 16-bit PCM inside a RIFF/WAVE container (`server/processing/engine.ts` re-probes and rejects
 * anything else before publishing it). That makes a chunk a plain byte range of the artifact's
 * `data` payload rather than a re-encode: no FFmpeg pass, no second download of the source movie,
 * and no provider request that carries audio the caller did not select.
 *
 * Milliseconds of audio map to bytes at a fixed rate, so every boundary is derived from integer
 * microseconds and rounded onto a 2-byte frame. Timestamps are never inferred from byte counts;
 * the provider reports seconds relative to the slice, and the worker adds the chunk's
 * `request_start_us` to place them on the source timeline.
 */
import type { ObjectStorage } from '../storage/types.js'

export const AUDIO_SAMPLE_RATE = 16_000
export const AUDIO_CHANNELS = 1
export const AUDIO_BITS_PER_SAMPLE = 16
/** Bytes of PCM per second of 16 kHz mono s16le audio. */
export const AUDIO_BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * (AUDIO_BITS_PER_SAMPLE / 8)
/** RIFF chunks precede `data`; ffmpeg writes a small `LIST` block, so a few KiB covers any header. */
const HEADER_PROBE_BYTES = 4096
const WAV_HEADER_BYTES = 44
const PCM_FORMAT_TAG = 1

export type AudioSliceErrorCode = 'AUDIO_CONTAINER_INVALID' | 'AUDIO_RANGE_INVALID'

export class AudioSliceError extends Error {
  constructor(public readonly code: AudioSliceErrorCode) {
    super(code)
    this.name = 'AudioSliceError'
  }
}

export interface WavLayout {
  /** Byte offset of the first PCM sample within the object. */
  readonly dataOffset: number
  /** Payload length declared by the `data` chunk, which may exceed the stored object if truncated. */
  readonly dataLength: number
  readonly sampleRate: number
  readonly channels: number
  readonly bitsPerSample: number
}

const invalidContainer = (): AudioSliceError => new AudioSliceError('AUDIO_CONTAINER_INVALID')

/** Parses the PCM `fmt ` and `data` chunks, rejecting every layout the pipeline cannot produce. */
export function parseWavLayout(bytes: Uint8Array): WavLayout {
  if (bytes.byteLength < 12) throw invalidContainer()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number) => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw invalidContainer()
  let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset)
    const declared = view.getUint32(offset + 4, true)
    const payload = offset + 8
    if (id === 'fmt ') {
      if (declared < 16 || payload + 16 > bytes.byteLength) throw invalidContainer()
      format = {
        audioFormat: view.getUint16(payload, true),
        channels: view.getUint16(payload + 2, true),
        sampleRate: view.getUint32(payload + 4, true),
        bitsPerSample: view.getUint16(payload + 14, true),
      }
    } else if (id === 'data') {
      if (!format) throw invalidContainer()
      if (format.audioFormat !== PCM_FORMAT_TAG || format.channels !== AUDIO_CHANNELS || format.sampleRate !== AUDIO_SAMPLE_RATE || format.bitsPerSample !== AUDIO_BITS_PER_SAMPLE) throw invalidContainer()
      return { dataOffset: payload, dataLength: declared, sampleRate: format.sampleRate, channels: format.channels, bitsPerSample: format.bitsPerSample }
    }
    // Chunks are word aligned: an odd payload is followed by one pad byte.
    offset = payload + declared + (declared % 2)
  }
  throw invalidContainer()
}

export interface AudioSliceRange {
  /** Absolute byte offset inside the stored object, ready to be used as a read range. */
  readonly byteStart: number
  readonly byteLength: number
  /** Source-timeline span actually covered by the returned PCM, after frame alignment. */
  readonly startUs: number
  readonly endUs: number
}

const frameBytes = AUDIO_CHANNELS * (AUDIO_BITS_PER_SAMPLE / 8)
const usToBytes = (us: number): number => (us * AUDIO_BYTES_PER_SECOND) / 1_000_000
const alignDown = (bytes: number): number => bytes - (bytes % frameBytes)

/**
 * Maps a chunk's request span onto bytes of the artifact's PCM payload. `artifactStartUs` is the
 * source-timeline instant the artifact begins at, so a stream whose `start_time` is non-zero keeps
 * its original offsets. A span that begins outside the stored audio is refused rather than silently
 * mapped onto a different piece of it; a span that merely runs past the end is bounded by the real
 * payload, and the reported timestamps then describe exactly what is returned.
 */
export function planAudioSlice(layout: WavLayout, artifactBytes: number, artifactStartUs: number, requestStartUs: number, requestEndUs: number): AudioSliceRange {
  const available = layout.dataLength
  if (!Number.isSafeInteger(available) || available < frameBytes || available % frameBytes !== 0 || layout.dataOffset + available > artifactBytes) throw invalidContainer()
  const startUs = requestStartUs - artifactStartUs
  const endUs = requestEndUs - artifactStartUs
  if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || startUs < 0 || endUs <= startUs) throw new AudioSliceError('AUDIO_RANGE_INVALID')
  const payloadStart = alignDown(Math.round(usToBytes(startUs)))
  const requestedEnd = alignDown(Math.round(usToBytes(endUs)))
  if (payloadStart >= available || requestedEnd > available + frameBytes) throw new AudioSliceError('AUDIO_RANGE_INVALID')
  const byteStart = layout.dataOffset + payloadStart
  const payloadEnd = Math.min(requestedEnd, available)
  if (payloadEnd <= payloadStart) throw new AudioSliceError('AUDIO_RANGE_INVALID')
  // Report the span the returned frames really cover so a caller never labels a slice with times it
  // does not contain.
  const startMicros = Math.round((payloadStart * 1_000_000) / AUDIO_BYTES_PER_SECOND)
  const endMicros = Math.round((payloadEnd * 1_000_000) / AUDIO_BYTES_PER_SECOND)
  return { byteStart, byteLength: payloadEnd - payloadStart, startUs: artifactStartUs + startMicros, endUs: artifactStartUs + endMicros }
}

/** Wraps PCM bytes in a minimal canonical WAVE header so providers receive a complete container. */
export function wavFromPcm(pcm: Uint8Array): Uint8Array {
  const header = new Uint8Array(WAV_HEADER_BYTES)
  const view = new DataView(header.buffer)
  const ascii = (offset: number, text: string) => { for (let index = 0; index < text.length; index += 1) header[offset + index] = text.charCodeAt(index) }
  ascii(0, 'RIFF'); view.setUint32(4, WAV_HEADER_BYTES - 8 + pcm.byteLength, true); ascii(8, 'WAVE')
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, PCM_FORMAT_TAG, true); view.setUint16(22, AUDIO_CHANNELS, true)
  view.setUint32(24, AUDIO_SAMPLE_RATE, true); view.setUint32(28, AUDIO_BYTES_PER_SECOND, true)
  view.setUint16(32, frameBytes, true); view.setUint16(34, AUDIO_BITS_PER_SAMPLE, true)
  ascii(36, 'data'); view.setUint32(40, pcm.byteLength, true)
  const out = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength)
  out.set(header, 0); out.set(pcm, WAV_HEADER_BYTES)
  return out
}

/** Reads exactly `length` bytes of the pinned artifact version, never more than asked for. */
export async function readExact(storage: ObjectStorage, input: { key: string; etag: string; length: number; start?: number; signal?: AbortSignal }): Promise<Uint8Array> {
  if (!Number.isSafeInteger(input.length) || input.length < 1) throw new AudioSliceError('AUDIO_CONTAINER_INVALID')
  const start = input.start ?? 0
  if (!Number.isSafeInteger(start) || start < 0) throw new AudioSliceError('AUDIO_RANGE_INVALID')
  const parts: Uint8Array[] = []
  let received = 0
  for await (const part of storage.readStream({ key: input.key, etag: input.etag, expectedSize: input.length, range: { start, length: input.length }, ...(input.signal ? { signal: input.signal } : {}) })) {
    if (input.signal?.aborted) throw new AudioSliceError('AUDIO_RANGE_INVALID')
    received += part.byteLength
    if (received > input.length) throw new AudioSliceError('AUDIO_CONTAINER_INVALID')
    parts.push(part)
  }
  if (received !== input.length) throw new AudioSliceError('AUDIO_CONTAINER_INVALID')
  if (parts.length === 1 && parts[0].byteOffset === 0 && parts[0].byteLength === received) return parts[0]
  const joined = new Uint8Array(received)
  let offset = 0
  for (const part of parts) { joined.set(part, offset); offset += part.byteLength }
  return joined
}

export interface ChunkAudio {
  readonly wav: Uint8Array
  /** Source-timeline span the returned audio covers; the chunk's request span after frame alignment. */
  readonly startUs: number
  readonly endUs: number
}

/**
 * Builds the provider payload for one chunk: a bounded slice of the artifact's PCM plus a fresh
 * header. Nothing outside `[requestStartUs, requestEndUs)` is read or transmitted.
 */
export async function readChunkAudio(storage: ObjectStorage, input: {
  key: string; etag: string; size: number; artifactStartUs: number; requestStartUs: number; requestEndUs: number
  maxBytes: number; signal?: AbortSignal
}): Promise<ChunkAudio> {
  const probe = Math.min(input.size, HEADER_PROBE_BYTES)
  const layout = parseWavLayout(await readExact(storage, { key: input.key, etag: input.etag, length: probe, signal: input.signal }))
  const range = planAudioSlice(layout, input.size, input.artifactStartUs, input.requestStartUs, input.requestEndUs)
  if (range.byteLength + WAV_HEADER_BYTES > input.maxBytes) throw new AudioSliceError('AUDIO_RANGE_INVALID')
  const pcm = await readExact(storage, { key: input.key, etag: input.etag, length: range.byteLength, start: range.byteStart, signal: input.signal })
  return { wav: wavFromPcm(pcm), startUs: range.startUs, endUs: range.endUs }
}
