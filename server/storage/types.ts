export type StorageErrorCode = 'STORAGE_UNAVAILABLE' | 'STORAGE_CONFLICT' | 'STORAGE_INVALID' | 'STORAGE_NOT_FOUND'
export class StorageError extends Error {
  constructor(public readonly code: StorageErrorCode) { super(code); this.name = 'StorageError' }
}
export interface StoredObject {
  size: number
  etag: string
  contentType: string
  checksum: string | null
  metadata: Record<string, string>
}
export interface StoragePart { partNumber: number; size: number; etag: string }
export interface SignedDownload { url: string; expiresAt: string }
export interface SignedUrl extends SignedDownload { headers: Record<string, string> }
export interface MultipartAddress { key: string; uploadId: string }
export interface StreamRequest { key: string; etag: string; expectedSize: number; range?: { start: number; length: number }; signal?: AbortSignal }
export interface PromoteRequest { stagingKey: string; finalKey: string; etag: string; size: number; mimeType: string; metadata: Record<string, string> }
export interface GeneratedUpload { key: string; source: AsyncIterable<Uint8Array>; size: number; mimeType: 'image/jpeg' | 'audio/wav' | 'audio/x-wav' | 'audio/mpeg' | 'audio/mp3' | 'audio/aac' | 'audio/ogg' | 'audio/flac' | 'audio/mp4' | 'application/octet-stream' | 'video/mp4' | 'application/json'; checksum: string; signal?: AbortSignal }

/** Application-owned random keys only. Never expose write URLs for final/ keys.
 * The media service serializes each session and persists its deterministic final key.
 * A validated stream pins an ETag; promotion copies exactly that version of staging.
 */
export interface ObjectStorage {
  head(key: string): Promise<StoredObject | null>
  readHeader(input: { key: string; etag: string; bytes?: number }): Promise<Uint8Array>
  readStream(input: StreamRequest): AsyncIterable<Uint8Array>
  signPut(input: { key: string; size: number; checksum: string }): Promise<SignedUrl>
  putGenerated?(input: GeneratedUpload): Promise<StoredObject>
  findMultipart(input: { key: string }): Promise<string | null>
  createMultipart(input: { key: string }): Promise<string>
  signPart(input: MultipartAddress & { partNumber: number; size: number; checksum: string }): Promise<SignedUrl>
  listParts(input: MultipartAddress): Promise<StoragePart[]>
  completeMultipart(input: MultipartAddress & { parts: StoragePart[] }): Promise<void>
  abortMultipart(input: MultipartAddress): Promise<void>
  delete(key: string): Promise<void>
  promote(input: PromoteRequest): Promise<StoredObject>
  signGet(input: { key: string; mimeType: string; disposition: 'inline' | 'attachment' }): Promise<SignedDownload>
}
