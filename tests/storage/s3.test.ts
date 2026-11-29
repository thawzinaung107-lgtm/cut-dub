import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { PutObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, describe, expect, it } from 'vitest'
import { assertLocalTestStorage, getMediaLimits, getStorageConfig, mediaLimits } from '../../server/storage/config.js'
import { createS3Client, S3ObjectStorage } from '../../server/storage/s3.js'
import type { SignedUrl } from '../../server/storage/types.js'

const config = getStorageConfig()
if (!config) throw new Error('Storage integration tests require explicit STORAGE_* configuration and a provisioned private local test bucket')
assertLocalTestStorage(config)
const storage = new S3ObjectStorage({ ...config, listPageSize: 1 })
const admin = createS3Client(config)
const objects: string[] = []
const uploads: { key: string; uploadId: string }[] = []
const md5 = (body: Uint8Array) => createHash('md5').update(body).digest('base64')
const objectKey = (prefix: 'staging' | 'final') => { const key = `${prefix}/${randomUUID()}`; objects.push(key); return key }
async function put(signed: SignedUrl, body: Uint8Array): Promise<Response> {
  // Fetch receives a bounded fixture; production browsers use Blob-backed XHR.
  const response = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: Buffer.from(body), signal: AbortSignal.timeout(15000) })
  await response.body?.cancel()
  return response
}
async function upload(body: Uint8Array): Promise<{ key: string; etag: string }> {
  const key = objectKey('staging')
  const result = await put(await storage.signPut({ key, size: body.byteLength, checksum: md5(body) }), body)
  expect(result.status).toBe(200)
  const object = await storage.head(key)
  expect(object?.size).toBe(body.byteLength)
  return { key, etag: object!.etag }
}
async function digest(key: string, etag: string, expectedSize: number): Promise<string> {
  const hash = createHash('md5')
  for await (const chunk of storage.readStream({ key, etag, expectedSize })) hash.update(chunk)
  return hash.digest('base64')
}

afterAll(async () => {
  try {
    for (const item of uploads) await storage.abortMultipart(item)
    for (const key of objects) await storage.delete(key)
  } finally { storage.close(); admin.destroy() }
})

describe('real local S3 object storage', () => {
  it('uses the mandatory defaults and enforces staging-only signed uploads', async () => {
    expect(getMediaLimits({})).toEqual(mediaLimits)
    expect(mediaLimits).toMatchObject({ limits: { video: 2147483648, image: 20971520, audio: 209715200 }, quotaBytes: 5368709120, multipartThreshold: 67108864, partSize: 16777216, partConcurrency: 2, maxActiveUploads: 2, urlExpiresSeconds: 300, sessionExpiresHours: 24 })
    await expect(storage.signPut({ key: objectKey('final'), size: 5, checksum: md5(Buffer.from('hello')) })).rejects.toMatchObject({ code: 'STORAGE_INVALID' })
    await expect(storage.signPart({ key: objectKey('staging'), uploadId: 'invalid', partNumber: 0, size: 5, checksum: md5(Buffer.from('hello')) })).rejects.toMatchObject({ code: 'STORAGE_INVALID' })
    await expect(storage.signGet({ key: objectKey('staging'), mimeType: 'image/png', disposition: 'inline' })).rejects.toMatchObject({ code: 'STORAGE_INVALID' })
    expect(getStorageConfig({})).toBeNull()
    expect(() => getStorageConfig({ STORAGE_BUCKET: 'partial-test' })).toThrow()
  })

  it('binds MD5 and Content-Length, rejects corrupted data, and bounds conditional reads', async () => {
    const body = Buffer.alloc(8192, 42)
    const key = objectKey('staging')
    const signed = await storage.signPut({ key, size: body.length, checksum: md5(body) })
    const headers = new URL(signed.url).searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
    expect(headers).toContain('content-length')
    expect(headers).toContain('content-md5')
    expect(headers).toContain('content-type')
    const corrupt = Buffer.alloc(body.length, 43)
    expect((await put(signed, corrupt)).status).not.toBe(200)
    const changedChecksum = await put({ ...signed, headers: { ...signed.headers, 'Content-MD5': md5(corrupt) } }, corrupt)
    expect(changedChecksum.status).not.toBe(200)
    const short = body.subarray(0, body.length - 1)
    expect((await put(signed, short)).status).not.toBe(200)
    expect(await storage.head(key)).toBeNull()
    expect((await put(signed, body)).status).toBe(200)
    const object = (await storage.head(key))!
    expect(object.checksum).toBe(md5(body))
    const header = await storage.readHeader({ key, etag: object.etag, bytes: 32 })
    expect(header).toEqual(new Uint8Array(body.subarray(0, 32)))
    expect(await digest(key, object.etag, body.length)).toBe(md5(body))
    await expect(storage.readHeader({ key, etag: object.etag, bytes: 65537 })).rejects.toMatchObject({ code: 'STORAGE_INVALID' })
    await expect(storage.readHeader({ key, etag: '"invalid"', bytes: 32 })).rejects.toMatchObject({ code: 'STORAGE_CONFLICT' })
    await expect(digest(key, object.etag, body.length - 1)).rejects.toMatchObject({ code: 'STORAGE_INVALID' })
  })

  it('terminates an authorized object download when its processing deadline is cancelled', async () => {
    const bytes = new Uint8Array(1024 * 1024).fill(42)
    const { key, etag } = await upload(bytes)
    const controller = new AbortController()
    const iterator = storage.readStream({ key, etag, expectedSize: bytes.length, signal: controller.signal })[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    expect(first.value!.byteLength).toBeLessThan(bytes.length)
    controller.abort()
    await expect(iterator.next()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
    const alreadyAborted = storage.readStream({ key, etag, expectedSize: bytes.length, signal: controller.signal })[Symbol.asyncIterator]()
    await expect(alreadyAborted.next()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
  })

  it('promotes only the validated staging ETag and keeps final bytes and metadata immutable', async () => {
    const body = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    const staged = await upload(body)
    const finalKey = objectKey('final')
    const metadata = { 'upload-id': randomUUID(), checksum: md5(body) }
    const request = { stagingKey: staged.key, finalKey, etag: staged.etag, size: body.length, mimeType: 'image/png', metadata }
    const object = await storage.promote(request)
    expect(object.metadata).toMatchObject({ ...metadata, 'source-etag': staged.etag })
    expect(await storage.promote(request)).toEqual(object)
    const download = await storage.signGet({ key: finalKey, mimeType: 'image/png', disposition: 'attachment' })
    const response = await fetch(download.url, { signal: AbortSignal.timeout(15000) })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body)
    await admin.send(new PutObjectCommand({ Bucket: config.bucket, Key: staged.key, Body: Buffer.alloc(body.length, 42), ContentType: 'text/html' }), { abortSignal: AbortSignal.timeout(15000) })
    expect(await digest(finalKey, object.etag, body.length)).toBe(metadata.checksum)
    await expect(storage.promote({ ...request, finalKey: objectKey('final') })).rejects.toMatchObject({ code: 'STORAGE_CONFLICT' })
    await expect(storage.promote({ ...request, metadata: { ...metadata, 'upload-id': randomUUID() } })).rejects.toMatchObject({ code: 'STORAGE_CONFLICT' })
    const inline = await storage.signGet({ key: finalKey, mimeType: 'image/png', disposition: 'inline' })
    const range = await fetch(inline.url, { headers: { Range: 'bytes=0-3' }, signal: AbortSignal.timeout(15000) })
    expect(range.status).toBe(206)
    expect(range.headers.get('content-disposition')).toBe('inline')
    expect(Buffer.from(await range.arrayBuffer())).toEqual(body.subarray(0, 4))
    const unsigned = new URL(download.url); unsigned.search = ''
    const denied = await fetch(unsigned, { signal: AbortSignal.timeout(15000) })
    await denied.body?.cancel()
    expect(denied.status).toBe(403)
  })

  it('expires signed downloads and allows fresh full and range requests', async () => {
    const body = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 11, 12, 13, 14])
    const staged = await upload(body)
    const finalKey = objectKey('final')
    await storage.promote({ stagingKey: staged.key, finalKey, etag: staged.etag, size: body.length, mimeType: 'image/png', metadata: { 'upload-id': randomUUID(), checksum: md5(body) } })
    const shortLived = new S3ObjectStorage({ ...config, urlExpiresSeconds: 1 })
    try {
      const expired = await shortLived.signGet({ key: finalKey, mimeType: 'image/png', disposition: 'inline' })
      await delay(Math.max(0, Date.parse(expired.expiresAt) - Date.now() + 1100))
      const denied = await fetch(expired.url, { signal: AbortSignal.timeout(15000) })
      await denied.body?.cancel()
      expect(denied.status).toBe(403)
      const fresh = await storage.signGet({ key: finalKey, mimeType: 'image/png', disposition: 'inline' })
      const full = await fetch(fresh.url, { signal: AbortSignal.timeout(15000) })
      expect(full.status).toBe(200)
      expect(Buffer.from(await full.arrayBuffer())).toEqual(body)
      const range = await fetch(fresh.url, { headers: { Range: 'bytes=0-3' }, signal: AbortSignal.timeout(15000) })
      expect(range.status).toBe(206)
      expect(Buffer.from(await range.arrayBuffer())).toEqual(body.subarray(0, 4))
    } finally { shortLived.close() }
  })

  it('paginates provider ListParts, verifies streamed multipart bytes, and aborts safely', async () => {
    const key = objectKey('staging')
    const uploadId = await storage.createMultipart({ key })
    const input = { key, uploadId }; uploads.push(input)
    expect(await storage.findMultipart({ key })).toBe(uploadId)
    expect(await storage.createMultipart({ key })).toBe(uploadId)
    const body = Buffer.alloc(5 * 1024 * 1024, 7)
    const tail = Buffer.from('multipart-tail')
    for (const [index, chunk] of [body, body, tail].entries()) {
      const signed = await storage.signPart({ ...input, partNumber: index + 1, size: chunk.length, checksum: md5(chunk) })
      const signedHeaders = new URL(signed.url).searchParams.get('X-Amz-SignedHeaders') ?? ''
      expect(signedHeaders).toContain('content-length')
      expect(signedHeaders).toContain('content-md5')
      expect((await put(signed, chunk)).status).toBe(200)
    }
    const parts = await storage.listParts(input)
    expect(parts.map((part) => ({ partNumber: part.partNumber, size: part.size }))).toEqual([{ partNumber: 1, size: body.length }, { partNumber: 2, size: body.length }, { partNumber: 3, size: tail.length }])
    await storage.completeMultipart({ ...input, parts })
    const object = (await storage.head(key))!
    const fullChecksum = createHash('md5').update(body).update(body).update(tail).digest('base64')
    expect(await digest(key, object.etag, body.length * 2 + tail.length)).toBe(fullChecksum)
    await expect(storage.listParts(input)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' })
    const aborted = { key: objectKey('staging'), uploadId: '' }
    aborted.uploadId = await storage.createMultipart({ key: aborted.key }); uploads.push(aborted)
    await storage.abortMultipart(aborted)
    await storage.abortMultipart(aborted)
    expect(await storage.findMultipart({ key: aborted.key })).toBeNull()
    await expect(storage.listParts(aborted)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' })
    await storage.delete(key)
    expect(await storage.head(key)).toBeNull()
  })

  it('denies anonymous bucket listing and restricts CORS to exact configured origins', async () => {
    const url = new URL(`${config.endpoint}/${config.bucket}`); url.searchParams.set('list-type', '2')
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
    await response.body?.cancel()
    expect(response.status).toBe(403)
    const signed = await storage.signPut({ key: objectKey('staging'), size: 5, checksum: md5(Buffer.from('hello')) })
    const origin = process.env.STORAGE_CORS_ORIGINS?.split(',')[0]
    if (!origin) throw new Error('Storage CORS integration tests require STORAGE_CORS_ORIGINS')
    const allowed = await fetch(signed.url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-md5,content-type' }, signal: AbortSignal.timeout(15000) })
    await allowed.body?.cancel()
    expect(allowed.status).toBeLessThan(300)
    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin)
    const denied = await fetch(signed.url, { method: 'OPTIONS', headers: { Origin: 'https://untrusted.example', 'Access-Control-Request-Method': 'PUT' }, signal: AbortSignal.timeout(15000) })
    await denied.body?.cancel()
    expect(denied.headers.get('access-control-allow-origin')).not.toBe('*')
    expect(denied.headers.get('access-control-allow-origin')).not.toBe('https://untrusted.example')
  })
})
