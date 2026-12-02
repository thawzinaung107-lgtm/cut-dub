import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand,
  CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListMultipartUploadsCommand, ListPartsCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { Readable } from 'node:stream'
import type { StorageConfig } from './config.js'
import { StorageError, type GeneratedUpload, type MultipartAddress, type ObjectStorage, type PromoteRequest, type SignedUrl, type StoragePart, type StoredObject, type StreamRequest } from './types.js'

const maxObjectSize = 5 * 1024 ** 3
const trustedMimes: Record<string, true> = {
  'video/mp4': true, 'video/webm': true, 'video/quicktime': true,
  'video/x-matroska': true, 'video/matroska': true,
  'audio/mpeg': true, 'audio/wav': true, 'audio/x-wav': true, 'audio/mp4': true,
  'audio/mp3': true, 'audio/aac': true, 'audio/ogg': true, 'audio/flac': true, 'application/octet-stream': true,
  'image/jpeg': true, 'image/png': true, 'image/webp': true, 'application/json': true,
}

function key(value: string, prefix?: 'staging/' | 'final/'): void {
  if (!/^(staging|final)\/[a-zA-Z0-9/_-]{1,240}$/.test(value) || (prefix && !value.startsWith(prefix))) throw new StorageError('STORAGE_INVALID')
}
function size(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxObjectSize) throw new StorageError('STORAGE_INVALID')
}
function checksum(value: string): void {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(value) || Buffer.from(value, 'base64').toString('base64') !== value) throw new StorageError('STORAGE_INVALID')
}
function partNumber(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 10000) throw new StorageError('STORAGE_INVALID')
}
function address(input: MultipartAddress): void {
  key(input.key, 'staging/')
  if (!input.uploadId || input.uploadId.length > 2048) throw new StorageError('STORAGE_INVALID')
}
function normalized(error: unknown): StorageError {
  if (error instanceof StorageError) return error
  const failure = error && typeof error === 'object' ? error : {}
  const name = 'name' in failure && typeof failure.name === 'string' ? failure.name : ''
  const metadata = '$metadata' in failure && failure.$metadata && typeof failure.$metadata === 'object' ? failure.$metadata : {}
  const status = 'httpStatusCode' in metadata && typeof metadata.httpStatusCode === 'number' ? metadata.httpStatusCode : 0
  if (status === 404 || ['NoSuchKey', 'NotFound', 'NoSuchUpload'].includes(name)) return new StorageError('STORAGE_NOT_FOUND')
  if ([409, 412].includes(status)) return new StorageError('STORAGE_CONFLICT')
  return new StorageError('STORAGE_UNAVAILABLE')
}

export function createS3Client(config: StorageConfig): S3Client {
  return new S3Client({
    endpoint: config.endpoint, region: config.region, forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: Math.min(config.requestTimeoutMs, 5000), socketTimeout: config.requestTimeoutMs },
  })
}

export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client
  constructor(private readonly config: StorageConfig) { this.client = createS3Client(config) }
  close(): void { this.client.destroy() }

  async head(objectKey: string): Promise<StoredObject | null> {
    key(objectKey)
    try {
      const result = await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: objectKey }), { abortSignal: AbortSignal.timeout(this.config.requestTimeoutMs) })
      if (!Number.isSafeInteger(result.ContentLength) || result.ContentLength! < 0 || !result.ETag) throw new StorageError('STORAGE_INVALID')
      const metadata = result.Metadata ?? {}
      const plainMd5 = /^"?[a-fA-F0-9]{32}"?$/.test(result.ETag) ? Buffer.from(result.ETag.replaceAll('"', ''), 'hex').toString('base64') : null
      return { size: result.ContentLength!, etag: result.ETag, contentType: result.ContentType ?? 'application/octet-stream', checksum: metadata.checksum ?? plainMd5, metadata }
    } catch (error) {
      const failure = normalized(error)
      if (failure.code === 'STORAGE_NOT_FOUND') return null
      throw failure
    }
  }

  private async *read(input: StreamRequest, range?: string): AsyncGenerator<Uint8Array> {
    key(input.key); size(input.expectedSize)
    if (!input.etag || input.etag.length > 256) throw new StorageError('STORAGE_INVALID')
    const controller = new AbortController()
    let body: Readable | undefined
    const abort = () => { controller.abort(); body?.destroy(new StorageError('STORAGE_UNAVAILABLE')) }
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()
    const timer = setTimeout(() => { controller.abort(); body?.destroy(new StorageError('STORAGE_UNAVAILABLE')) }, this.config.streamTimeoutMs)
    timer.unref()
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: input.key, IfMatch: input.etag, Range: range }), { abortSignal: controller.signal })
      if (!(result.Body instanceof Readable)) throw new StorageError('STORAGE_INVALID')
      body = result.Body
      if (result.ContentLength !== input.expectedSize || (range && !result.ContentRange)) throw new StorageError('STORAGE_INVALID')
      let received = 0
      for await (const chunk of body) {
        if (!(chunk instanceof Uint8Array)) throw new StorageError('STORAGE_INVALID')
        received += chunk.byteLength
        if (received > input.expectedSize) throw new StorageError('STORAGE_INVALID')
        yield chunk
      }
      if (received !== input.expectedSize) throw new StorageError('STORAGE_INVALID')
    } catch (error) { throw normalized(error) }
    finally { clearTimeout(timer); input.signal?.removeEventListener('abort', abort); body?.destroy(); controller.abort() }
  }

  readStream(input: StreamRequest): AsyncIterable<Uint8Array> {
    // An explicit range is a private slice of a pinned version, never a way to read past it.
    if (!input.range) return this.read(input)
    const { start, length } = input.range
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1) throw new StorageError('STORAGE_INVALID')
    return this.read(input, `bytes=${start}-${start + length - 1}`)
  }
  async putGenerated(input: GeneratedUpload): Promise<StoredObject> {
    key(input.key, 'final/'); size(input.size); checksum(input.checksum)
    if (!Object.hasOwn(trustedMimes, input.mimeType)) throw new StorageError('STORAGE_INVALID')
    const existing = await this.head(input.key)
    if (existing) {
      if (existing.size !== input.size || existing.checksum !== input.checksum || existing.contentType !== input.mimeType) throw new StorageError('STORAGE_CONFLICT')
      return existing
    }
    const body = Readable.from(input.source)
    try {
      const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(this.config.streamTimeoutMs)]) : AbortSignal.timeout(this.config.streamTimeoutMs)
      await this.client.send(new PutObjectCommand({ Bucket: this.config.bucket, Key: input.key, Body: body, ContentLength: input.size, ContentMD5: input.checksum, ContentType: input.mimeType, ContentDisposition: 'attachment', CacheControl: 'private, no-store', Metadata: { checksum: input.checksum } }), { abortSignal: signal })
      const stored = await this.head(input.key)
      if (!stored || stored.size !== input.size || stored.checksum !== input.checksum || stored.contentType !== input.mimeType) throw new StorageError('STORAGE_CONFLICT')
      return stored
    } catch (error) { throw normalized(error) }
    finally { body.destroy() }
  }

  async readHeader(input: { key: string; etag: string; bytes?: number }): Promise<Uint8Array> {
    const bytes = input.bytes ?? 4096
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > 65536) throw new StorageError('STORAGE_INVALID')
    const object = await this.head(input.key)
    if (!object) throw new StorageError('STORAGE_NOT_FOUND')
    const count = Math.min(bytes, object.size)
    if (!count) throw new StorageError('STORAGE_INVALID')
    const output = new Uint8Array(count)
    let offset = 0
    for await (const chunk of this.read({ key: input.key, etag: input.etag, expectedSize: count }, `bytes=0-${count - 1}`)) { output.set(chunk, offset); offset += chunk.byteLength }
    return output
  }

  async signPut(input: { key: string; size: number; checksum: string }): Promise<SignedUrl> {
    key(input.key, 'staging/'); size(input.size); checksum(input.checksum)
    const command = new PutObjectCommand({ Bucket: this.config.bucket, Key: input.key, ContentLength: input.size, ContentMD5: input.checksum, ContentType: 'application/octet-stream', ContentDisposition: 'attachment', CacheControl: 'private, no-store' })
    try {
      const url = await getSignedUrl(this.client, command, { expiresIn: this.config.urlExpiresSeconds, signableHeaders: new Set(['content-length', 'content-md5', 'content-type', 'content-disposition', 'cache-control']) })
      return { url, expiresAt: new Date(Date.now() + this.config.urlExpiresSeconds * 1000).toISOString(), headers: { 'Content-MD5': input.checksum, 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'Cache-Control': 'private, no-store' } }
    } catch (error) { throw normalized(error) }
  }

  async findMultipart(input: { key: string }): Promise<string | null> {
    key(input.key, 'staging/')
    let found: string | null = null
    let keyMarker: string | undefined
    let uploadMarker: string | undefined
    let scanned = 0
    const signal = AbortSignal.timeout(this.config.requestTimeoutMs)
    try {
      for (let page = 0; page < 10000; page++) {
        const result = await this.client.send(new ListMultipartUploadsCommand({ Bucket: this.config.bucket, Prefix: input.key, KeyMarker: keyMarker, UploadIdMarker: uploadMarker, MaxUploads: this.config.listPageSize }), { abortSignal: signal })
        for (const upload of result.Uploads ?? []) {
          if (++scanned > 10000) throw new StorageError('STORAGE_CONFLICT')
          if (upload.Key !== input.key) continue
          if (!upload.UploadId || found) throw new StorageError('STORAGE_CONFLICT')
          found = upload.UploadId
        }
        if (!result.IsTruncated) return found
        if (!result.NextKeyMarker || !result.NextUploadIdMarker || (result.NextKeyMarker === keyMarker && result.NextUploadIdMarker === uploadMarker)) throw new StorageError('STORAGE_INVALID')
        keyMarker = result.NextKeyMarker
        uploadMarker = result.NextUploadIdMarker
      }
      throw new StorageError('STORAGE_CONFLICT')
    } catch (error) { throw normalized(error) }
  }

  async createMultipart(input: { key: string }): Promise<string> {
    key(input.key, 'staging/')
    const existing = await this.findMultipart(input)
    if (existing) return existing
    try {
      const result = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.config.bucket, Key: input.key, ContentType: 'application/octet-stream', ContentDisposition: 'attachment', CacheControl: 'private, no-store' }), { abortSignal: AbortSignal.timeout(this.config.requestTimeoutMs) })
      if (!result.UploadId) throw new StorageError('STORAGE_INVALID')
      return result.UploadId
    } catch (error) { throw normalized(error) }
  }

  async signPart(input: MultipartAddress & { partNumber: number; size: number; checksum: string }): Promise<SignedUrl> {
    address(input); partNumber(input.partNumber); size(input.size); checksum(input.checksum)
    try {
      const url = await getSignedUrl(this.client, new UploadPartCommand({ Bucket: this.config.bucket, Key: input.key, UploadId: input.uploadId, PartNumber: input.partNumber, ContentLength: input.size, ContentMD5: input.checksum }), { expiresIn: this.config.urlExpiresSeconds, signableHeaders: new Set(['content-length', 'content-md5']) })
      return { url, expiresAt: new Date(Date.now() + this.config.urlExpiresSeconds * 1000).toISOString(), headers: { 'Content-MD5': input.checksum } }
    } catch (error) { throw normalized(error) }
  }

  async listParts(input: MultipartAddress): Promise<StoragePart[]> {
    address(input)
    const parts: StoragePart[] = []
    let marker: string | undefined
    const signal = AbortSignal.timeout(this.config.requestTimeoutMs)
    try {
      do {
        const result = await this.client.send(new ListPartsCommand({ Bucket: this.config.bucket, Key: input.key, UploadId: input.uploadId, PartNumberMarker: marker, MaxParts: this.config.listPageSize }), { abortSignal: signal })
        for (const part of result.Parts ?? []) {
          if (part.PartNumber === undefined || part.Size === undefined || !part.ETag) throw new StorageError('STORAGE_INVALID')
          partNumber(part.PartNumber); size(part.Size)
          if (part.PartNumber <= (parts.at(-1)?.partNumber ?? 0) || parts.length >= 10000) throw new StorageError('STORAGE_INVALID')
          parts.push({ partNumber: part.PartNumber, size: part.Size, etag: part.ETag })
        }
        if (!result.IsTruncated) break
        const next = result.NextPartNumberMarker
        if (!next || !/^\d+$/.test(next) || Number(next) <= Number(marker ?? 0) || Number(next) > 10000) throw new StorageError('STORAGE_INVALID')
        marker = next
      } while (true)
      return parts
    } catch (error) { throw normalized(error) }
  }

  async completeMultipart(input: MultipartAddress & { parts: StoragePart[] }): Promise<void> {
    address(input)
    if (!input.parts.length || input.parts.length > 10000) throw new StorageError('STORAGE_INVALID')
    for (const [index, part] of input.parts.entries()) { partNumber(part.partNumber); size(part.size); if (part.partNumber !== index + 1 || !part.etag) throw new StorageError('STORAGE_INVALID') }
    try {
      await this.client.send(new CompleteMultipartUploadCommand({ Bucket: this.config.bucket, Key: input.key, UploadId: input.uploadId, MultipartUpload: { Parts: input.parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) } }), { abortSignal: AbortSignal.timeout(this.config.streamTimeoutMs) })
    } catch (error) { throw normalized(error) }
  }

  async abortMultipart(input: MultipartAddress): Promise<void> {
    address(input)
    try { await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.config.bucket, Key: input.key, UploadId: input.uploadId }), { abortSignal: AbortSignal.timeout(this.config.requestTimeoutMs) }) }
    catch (error) { const failure = normalized(error); if (failure.code !== 'STORAGE_NOT_FOUND') throw failure }
  }

  async delete(objectKey: string): Promise<void> {
    key(objectKey)
    try { await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: objectKey }), { abortSignal: AbortSignal.timeout(this.config.requestTimeoutMs) }) }
    catch (error) { throw normalized(error) }
  }

  async promote(input: PromoteRequest): Promise<StoredObject> {
    key(input.stagingKey, 'staging/'); key(input.finalKey, 'final/'); size(input.size)
    if (!Object.hasOwn(trustedMimes, input.mimeType) || !input.metadata['upload-id'] || !input.metadata.checksum) throw new StorageError('STORAGE_INVALID')
    checksum(input.metadata.checksum)
    const metadata = { ...input.metadata, 'source-etag': input.etag }
    for (const [name, value] of Object.entries(metadata)) if (!/^[a-z0-9-]{1,64}$/.test(name) || value.length > 256 || /[^\x20-\x7e]/.test(value)) throw new StorageError('STORAGE_INVALID')
    const verify = (object: StoredObject): StoredObject => {
      if (object.size !== input.size || object.contentType !== input.mimeType || Object.entries(metadata).some(([name, value]) => object.metadata[name] !== value)) throw new StorageError('STORAGE_CONFLICT')
      return object
    }
    const existing = await this.head(input.finalKey)
    if (existing) return verify(existing)
    try {
      await this.client.send(new CopyObjectCommand({
        Bucket: this.config.bucket, Key: input.finalKey,
        CopySource: `${encodeURIComponent(this.config.bucket)}/${input.stagingKey.split('/').map(encodeURIComponent).join('/')}`,
        CopySourceIfMatch: input.etag,
        MetadataDirective: 'REPLACE', Metadata: metadata,
        ContentType: input.mimeType, ContentDisposition: 'attachment', CacheControl: 'private, no-store',
      }), { abortSignal: AbortSignal.timeout(this.config.streamTimeoutMs) })
      const copied = await this.head(input.finalKey)
      if (!copied) throw new StorageError('STORAGE_UNAVAILABLE')
      return verify(copied)
    } catch (error) { throw normalized(error) }
  }

  async signGet(input: { key: string; mimeType: string; disposition: 'inline' | 'attachment' }): Promise<{ url: string; expiresAt: string }> {
    key(input.key, 'final/')
    if (!Object.hasOwn(trustedMimes, input.mimeType) || !['inline', 'attachment'].includes(input.disposition)) throw new StorageError('STORAGE_INVALID')
    try {
      const url = await getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.config.bucket, Key: input.key, ResponseContentType: input.mimeType, ResponseContentDisposition: input.disposition, ResponseCacheControl: 'private, no-store' }), { expiresIn: this.config.urlExpiresSeconds })
      return { url, expiresAt: new Date(Date.now() + this.config.urlExpiresSeconds * 1000).toISOString() }
    } catch (error) { throw normalized(error) }
  }
}
