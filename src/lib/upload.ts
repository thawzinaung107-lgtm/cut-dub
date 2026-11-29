import SparkMD5 from 'spark-md5'
import { mediaApi, MediaApiError, isReadyAsset, mediaErrorCode, type Asset, type Upload } from './media'

export type UploadPhase = 'idle' | 'hashing' | 'initializing' | 'uploading' | 'completing' | 'paused' | 'error' | 'cancelling' | 'aborted' | 'rejected' | 'complete'
export interface UploadProgress {
  phase: UploadPhase; fileName: string; size: number; loaded: number; hashed: number
  bytesPerSecond: number; etaSeconds: number | null; error: string | null; session: Upload | null
}
const HASH_CHUNK = 1024 * 1024
export function declaredMediaMime(file: File): string {
  if (file.type && !['application/octet-stream', 'binary/octet-stream'].includes(file.type.toLowerCase())) return file.type
  const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
  const known: Record<string, string> = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
  return known[extension] ?? 'application/octet-stream'
}
function stopped(signal: AbortSignal) { if (signal.aborted) throw new DOMException('Stopped', 'AbortError') }
/** Incremental MD5: no read exceeds 1 MiB and the file is never materialized in memory. */
export async function hashBlob(blob: Blob, signal: AbortSignal, progress?: (bytes: number) => void): Promise<string> {
  const hash = new SparkMD5.ArrayBuffer()
  try {
    for (let offset = 0; offset < blob.size; offset += HASH_CHUNK) {
      stopped(signal)
      const chunk = await blob.slice(offset, Math.min(offset + HASH_CHUNK, blob.size)).arrayBuffer()
      stopped(signal)
      hash.append(chunk)
      progress?.(Math.min(offset + HASH_CHUNK, blob.size))
    }
    stopped(signal)
    return btoa(hash.end(true))
  } finally { hash.destroy() }
}

function putBlob(url: string, headers: Record<string, string>, blob: Blob, signal: AbortSignal, progress: (bytes: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    stopped(signal)
    const xhr = new XMLHttpRequest()
    const abort = () => xhr.abort()
    const finish = () => signal.removeEventListener('abort', abort)
    xhr.open('PUT', url)
    xhr.timeout = 180000
    xhr.withCredentials = false
    for (const [name, value] of Object.entries(headers)) {
      // The browser derives this forbidden header from the exact Blob body.
      if (name.toLowerCase() !== 'content-length') xhr.setRequestHeader(name, value)
    }
    xhr.upload.onprogress = (event) => progress(Math.min(event.loaded, blob.size))
    xhr.onload = () => {
      finish()
      if (xhr.status < 200 || xhr.status >= 300) { reject(new MediaApiError(xhr.status === 401 || xhr.status === 403 ? 'UPLOAD_URL_EXPIRED' : 'UPLOAD_STORAGE_FAILED', xhr.status)); return }
      resolve(xhr.getResponseHeader('ETag') ?? '')
    }
    xhr.onerror = () => { finish(); reject(new MediaApiError('NETWORK_ERROR')) }
    xhr.ontimeout = () => { finish(); reject(new MediaApiError('UPLOAD_TIMEOUT')) }
    xhr.onabort = () => { finish(); reject(new DOMException('Stopped', 'AbortError')) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { finish(); reject(new DOMException('Stopped', 'AbortError')); return }
    xhr.send(blob)
  })
}

/** One original per controller. Retry always reconciles server state and obtains fresh URLs.
 * dispose() only stops local work; remote reservations remain discoverable in project media.
 * cancel() explicitly asks the server to abort; single PUT bytes may remain quarantined/charged.
 */
export class UploadController {
  private state: UploadProgress
  private file: File | null = null
  private checksum: string | null = null
  private readonly idempotencyKey = crypto.randomUUID()
  private initBody: { fileName: string; mimeType: string; size: number; checksum: string } | null = null
  private runSignal: AbortController | null = null
  private task: Promise<void> | null = null
  private disposed = false
  private cancelling = false
  private readonly listeners = new Set<(state: UploadProgress) => void>()
  constructor(private readonly projectId: string, session: Upload | null = null) {
    this.state = { phase: session ? 'paused' : 'idle', fileName: session?.asset.originalName ?? '', size: session?.asset.size ?? 0, loaded: session?.parts.reduce((sum, part) => sum + part.size, 0) ?? 0, hashed: 0, bytesPerSecond: 0, etaSeconds: null, error: null, session }
  }
  snapshot() { return this.state }
  subscribe(listener: (state: UploadProgress) => void) { this.listeners.add(listener); listener(this.state); return () => { this.listeners.delete(listener) } }
  private update(patch: Partial<UploadProgress>) {
    this.state = { ...this.state, ...patch }
    if (!this.disposed) for (const listener of this.listeners) listener(this.state)
  }
  start(file: File) {
    if (this.disposed || this.task || this.cancelling) return
    this.file = file
    this.checksum = null
    this.update({ fileName: file.name, size: file.size, hashed: 0, error: null })
    this.launch()
  }
  retry() { if (!this.disposed && !this.task && this.file && !this.cancelling) this.launch() }
  private launch() {
    const controller = new AbortController()
    this.runSignal = controller
    this.task = this.run(controller.signal).catch((error: unknown) => {
      controller.abort() // Stop the second part too; no hidden background retries.
      if (!this.disposed && !this.cancelling) this.update({ phase: 'error', error: mediaErrorCode(error), bytesPerSecond: 0, etaSeconds: null })
    }).finally(() => { if (this.runSignal === controller) this.runSignal = null; this.task = null })
  }
  private async run(signal: AbortSignal) {
    const file = this.file
    if (!file) return
    this.update({ phase: 'hashing', error: null, bytesPerSecond: 0, etaSeconds: null })
    if (!this.checksum) this.checksum = await hashBlob(file, signal, (hashed) => this.update({ hashed }))
    stopped(signal)
    let session = this.state.session
    if (session && (session.asset.size !== file.size || session.asset.checksum !== this.checksum)) throw new MediaApiError('FILE_CHECKSUM_MISMATCH')
    if (this.initBody && (this.initBody.size !== file.size || this.initBody.checksum !== this.checksum)) throw new MediaApiError('FILE_CHECKSUM_MISMATCH')
    this.update({ phase: 'initializing' })
    if (session) session = await mediaApi.getUpload(session.id, signal)
    else {
      // Do not abort an in-flight init response: retain its ID for explicit cancellation.
      // An unmounted view never issues further requests; recovery uses server project state.
      this.initBody ??= { fileName: file.name, mimeType: declaredMediaMime(file), size: file.size, checksum: this.checksum }
      try { session = await mediaApi.init(this.projectId, this.initBody, this.idempotencyKey) }
      catch (error) {
        if (error instanceof MediaApiError && error.status >= 400 && error.status < 500) this.initBody = null
        throw error
      }
    }
    this.update({ session })
    stopped(signal)
    if (session.projectId !== this.projectId) throw new MediaApiError('INVALID_RESPONSE')
    if (session.status === 'complete') { this.ready(session.asset); return }
    if (session.status === 'aborted' || session.status === 'rejected') throw new MediaApiError('UPLOAD_NOT_ACTIVE')
    const config = await mediaApi.config(signal)
    stopped(signal)
    if (session.mode === 'multipart') {
      session = await mediaApi.multipart(session.id, signal)
      this.update({ session })
    }
    stopped(signal)
    const accepted = new Map(session.parts.map((part) => [part.partNumber, part.size]))
    const inFlight = new Map<number, number>()
    const initialBytes = [...accepted.values()].reduce((sum, value) => sum + value, 0)
    const started = performance.now()
    const report = () => {
      const loaded = [...accepted.values(), ...inFlight.values()].reduce((sum, value) => sum + value, 0)
      const elapsed = (performance.now() - started) / 1000
      const bytesPerSecond = elapsed > 0.1 ? Math.max(0, loaded - initialBytes) / elapsed : 0
      this.update({ loaded, bytesPerSecond, etaSeconds: bytesPerSecond > 0 ? Math.max(0, file.size - loaded) / bytesPerSecond : null })
    }
    this.update({ phase: 'uploading', loaded: initialBytes })
    if (session.mode === 'single') {
      const signed = await mediaApi.uploadUrl(session.id, this.checksum, undefined, signal)
      stopped(signal)
      await putBlob(signed.url, signed.headers ?? {}, file.slice(0, file.size), signal, (bytes) => { inFlight.set(1, bytes); report() })
    } else {
      const currentSession = session
      const pending = Array.from({ length: currentSession.partCount }, (_, index) => index + 1).filter((number) => !accepted.has(number))
      let cursor = 0
      const worker = async () => {
        while (cursor < pending.length) {
          stopped(signal)
          const partNumber = pending[cursor++]
          const start = (partNumber - 1) * currentSession.partSize
          const blob = file.slice(start, Math.min(start + currentSession.partSize, file.size))
          const checksum = await hashBlob(blob, signal)
          const signed = await mediaApi.uploadUrl(currentSession.id, checksum, partNumber, signal)
          stopped(signal)
          const etag = await putBlob(signed.url, signed.headers ?? {}, blob, signal, (bytes) => { inFlight.set(partNumber, bytes); report() })
          if (!etag) throw new MediaApiError('STORAGE_ETAG_UNAVAILABLE')
          const acknowledged = await mediaApi.acknowledge(currentSession.id, partNumber, etag, signal)
          stopped(signal)
          const part = acknowledged.parts.find((item) => item.partNumber === partNumber)
          if (!part || part.size !== blob.size || part.checksum !== checksum) throw new MediaApiError('INVALID_RESPONSE')
          accepted.set(partNumber, part.size)
          inFlight.delete(partNumber)
          // Concurrent acknowledgements may arrive out of order: merge, never lose a part.
          const known = new Map((this.state.session?.parts ?? []).map((item) => [item.partNumber, item]))
          for (const item of acknowledged.parts) known.set(item.partNumber, item)
          this.update({ session: { ...acknowledged, parts: [...known.values()].sort((a, b) => a.partNumber - b.partNumber) } })
          report()
        }
      }
      let firstError: unknown
      let failed = false
      const guardedWorker = async () => {
        try { await worker() }
        catch (error) {
          if (!failed) { failed = true; firstError = error; this.runSignal?.abort() }
          throw error
        }
      }
      await Promise.allSettled(Array.from({ length: Math.min(2, config.partConcurrency) }, () => guardedWorker()))
      if (failed) throw firstError
    }
    stopped(signal)
    this.update({ phase: 'completing', loaded: file.size, etaSeconds: 0 })
    const result = await mediaApi.complete(session.id, signal)
    stopped(signal)
    this.ready(result.asset)
  }
  private ready(asset: Asset) {
    if (!isReadyAsset(asset)) throw new MediaApiError('MEDIA_NOT_READY')
    this.update({ phase: 'complete', loaded: asset.size, bytesPerSecond: 0, etaSeconds: 0, error: null, session: this.state.session ? { ...this.state.session, status: 'complete', asset } : null })
    this.file = null
  }
  async cancel() {
    if (this.disposed || this.cancelling) return
    this.cancelling = true
    this.update({ phase: 'cancelling', error: null })
    this.runSignal?.abort()
    await this.task
    if (this.disposed) return
    try {
      let session = this.state.session
      if (!session && this.initBody) {
        session = await mediaApi.init(this.projectId, this.initBody, this.idempotencyKey)
        if (this.disposed) return
        this.update({ session })
      }
      if (session) {
        const result = await mediaApi.abort(session.id)
        if (this.disposed) return
        this.update({ session: result })
        if (result.status === 'complete') { this.ready(result.asset); return }
        if (result.status === 'rejected') {
          this.file = null
          this.update({ phase: 'rejected', bytesPerSecond: 0, etaSeconds: null, error: null })
          return
        }
      }
      this.file = null
      this.update({ phase: 'aborted', bytesPerSecond: 0, etaSeconds: null })
    } catch (error) { if (!this.disposed) this.update({ phase: 'error', error: mediaErrorCode(error) }) }
    finally { this.cancelling = false }
  }
  dispose() { this.disposed = true; this.runSignal?.abort(); this.listeners.clear(); this.file = null }
}
