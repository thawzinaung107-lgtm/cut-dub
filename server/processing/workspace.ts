import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, rm, stat, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ObjectStorage } from '../storage/types.js'
import { ProbeError, type ProbeInput } from './probe.js'
import type { ProcessingConfig } from './config.js'

/**
 * Bounded, worker-local cache of verified source media shared across the stages of one pipeline.
 * Entries are keyed by asset identity plus the upload checksum, so an authorized, integrity-verified
 * copy is only reused for the exact bytes it was verified against. Bytes are never shared across owners.
 */
export interface SourceLease { file: string; size: number; release(): Promise<void> }
interface CacheEntry { key: string; directory: string; file: string; size: number; digest: string; lease: number; lastUsed: number }

const CACHE_PREFIX = 'source-cache-'
const entries = new Map<string, CacheEntry>()
let cachedBytes = 0

export function sourceCacheKey(input: ProbeInput, ownerId: string): string {
  return createHash('sha256').update(`${ownerId}\u0000${input.key}\u0000${input.etag}\u0000${input.size}\u0000${input.checksum}`).digest('hex')
}

export function sourceCacheStats(): { entries: number; bytes: number } { return { entries: entries.size, bytes: cachedBytes } }

async function evict(target: { bytes?: number; exclude?: string } = {}) {
  if (target.bytes !== undefined && cachedBytes <= target.bytes) return
  const candidates = [...entries.values()].filter((entry) => entry.lease === 0 && entry.key !== target.exclude).sort((a, b) => a.lastUsed - b.lastUsed)
  for (const entry of candidates) {
    if (target.bytes !== undefined && cachedBytes <= target.bytes) break
    await drop(entry)
  }
}

async function drop(entry: CacheEntry) {
  entries.delete(entry.key)
  cachedBytes -= entry.size
  await rm(entry.directory, { recursive: true, force: true })
}

/** Remove every cached source. Called on startup, shutdown and after cancellation sweeps. */
export async function purgeSourceCache(config: ProcessingConfig): Promise<void> {
  for (const entry of [...entries.values()]) await drop(entry)
  const names = await readdir(config.workspaceRoot).catch(() => [] as string[])
  for (const name of names) if (name.startsWith(CACHE_PREFIX)) await rm(join(config.workspaceRoot, name), { recursive: true, force: true })
  cachedBytes = 0
}

export async function sweepSourceCache(config: ProcessingConfig): Promise<void> {
  const now = Date.now()
  for (const entry of [...entries.values()]) if (entry.lease === 0 && now - entry.lastUsed > config.sourceCacheTtlMs) await drop(entry)
  await evict({ bytes: config.sourceCacheBytes })
}

/**
 * Obtain an integrity-verified source file for a stage. A cache hit avoids the download; a miss
 * streams from private storage into a private cache directory and verifies the MD5 checksum.
 * A cancelled or failed stage never leaves a partially written entry behind.
 */
export async function acquireSource(provider: ObjectStorage, input: ProbeInput, ownerId: string, signal: AbortSignal, config: ProcessingConfig): Promise<SourceLease> {
  const key = sourceCacheKey(input, ownerId)
  // Verify the private object still exists before anything else. A cached copy must never outlive
  // its source: without this, media deleted between stages would be served from the worker cache and
  // a retry would report success for bytes the owner no longer has. Classifying the outcome here also
  // keeps the two failures distinct — an absent object is a retryable storage outage, while an object
  // that no longer matches the recorded identity is a permanent integrity failure.
  const remote = await provider.head(input.key)
  if (!remote) throw new ProbeError('STORAGE_UNAVAILABLE', true)
  if (remote.size !== input.size || remote.etag !== input.etag) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
  const existing = entries.get(key)
  if (existing) {
    existing.lease += 1
    existing.lastUsed = Date.now()
    try {
      const info = await stat(existing.file)
      if (info.isFile() && info.size === input.size) return { file: existing.file, size: info.size, release: async () => { existing.lease = Math.max(0, existing.lease - 1); existing.lastUsed = Date.now() } }
    } catch { /* Fall through to a fresh download. */ }
    existing.lease = Math.max(0, existing.lease - 1)
    if (existing.lease === 0) await drop(existing)
  }
  if (input.size <= 0 || input.size > config.maxInputBytes || input.size > config.sourceCacheBytes) throw new ProbeError('PROCESSING_INPUT_TOO_LARGE')
  await evict({ bytes: config.sourceCacheBytes - input.size })
  if (cachedBytes + input.size > config.sourceCacheBytes) throw new ProbeError('WORKSPACE_QUOTA_EXCEEDED', true)
  await mkdir(config.workspaceRoot, { recursive: true, mode: 0o700 })
  const root = await lstat(config.workspaceRoot)
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) throw new ProbeError('WORKSPACE_UNSAFE')
  const directory = await mkdtemp(join(config.workspaceRoot, CACHE_PREFIX))
  const file = join(directory, 'source')
  const entry: CacheEntry = { key, directory, file, size: input.size, digest: input.checksum, lease: 1, lastUsed: Date.now() }
  try {
    if (signal.aborted) throw new ProbeError('PROCESSING_CANCELLED')
    const handle = await open(file, 'wx', 0o600)
    let written = 0
    const digest = createHash('md5')
    try {
      for await (const chunk of provider.readStream({ key: input.key, etag: input.etag, expectedSize: input.size, signal })) {
        if (signal.aborted) throw new ProbeError('PROCESSING_CANCELLED')
        written += chunk.byteLength
        if (written > input.size) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
        digest.update(chunk)
        let offset = 0
        while (offset < chunk.length) { const result = await handle.write(chunk, offset); offset += result.bytesWritten }
      }
    } finally { await handle.close() }
    if (signal.aborted) throw new ProbeError('PROCESSING_CANCELLED')
    if (written !== input.size || digest.digest('base64') !== input.checksum) throw new ProbeError('STORAGE_INTEGRITY_FAILED')
    entries.set(key, entry)
    cachedBytes += input.size
    return { file, size: input.size, release: async () => { entry.lease = Math.max(0, entry.lease - 1); entry.lastUsed = Date.now() } }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

/** Wrap a lease so a stage's own abort signal never deletes a copy another stage may still be using. */
export async function withSource<T>(provider: ObjectStorage, input: ProbeInput, ownerId: string, signal: AbortSignal, config: ProcessingConfig, operation: (file: string) => Promise<T>): Promise<T> {
  const lease = await acquireSource(provider, input, ownerId, signal, config)
  try { return await operation(lease.file) } finally { await lease.release() }
}
