# Upload architecture — Phase 2D

## Trust boundaries

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Authenticated API
  participant D as PostgreSQL
  participant S as Private S3-compatible storage
  B->>A: Initialize(project, filename, MIME, bytes, checksum, replay key)
  A->>D: Lock owner quota; reserve; create asset/session/project link
  A-->>B: Session identity and limits
  B->>A: Authorize single PUT or multipart part
  A-->>B: Short-lived URL for random staging key
  B->>S: Direct PUT Blob/slice with signed checksum/length
  B->>A: Complete session
  A->>S: List parts / complete multipart / HEAD exact size
  A->>S: Bounded signature read and streaming MD5
  A->>S: Copy pinned staging object into private immutable final key
  A->>D: Commit accepted asset, usage and activity once
  A-->>B: Complete asset; pending deeper validation
  B->>A: Request authorized preview URL
  A-->>B: Temporary final-object GET URL
  B->>S: Native range GET
```

Storage-specific SDK requests stay in the adapter. Browser input never chooses an object key, owner, storage endpoint or provider upload ID. API DTOs expose asset/session IDs, not storage credentials or permanent URLs.

## State and integrity

Uploads move from pending/uploading to complete, aborted or rejected. Asset validation is separately pending or pending_validation/rejected. A complete transfer with a supported file signature is not a malware or codec-validation certificate. Duration, dimensions and codec metadata remain null when unavailable.

Initialization validates extension/MIME/size and atomically reserves quota. A UUID idempotency key and request fingerprint prevent uncertain network retries from creating another session. Multipart creation and completion are session-serialized; server ListParts supplies actual sizes and ETags. Part checksums are fixed for a session/part so retries cannot silently change the file. Completion verifies exact object size and a full streaming checksum, then pins the source ETag when promoting it.

The final key is never the target of a browser-write URL. This prevents an outstanding staging PUT from replacing already accepted preview bytes. Recovery after an ambiguous provider completion/copy uses session identity and final-object metadata; database rollback cannot be treated as proof the external write did not happen.

## Browser controller

Incremental bounded hashing avoids `file.arrayBuffer()` on complete video files. XHR uploads Blob bodies/slices, reporting actual transmitted bytes, speed and remaining-time estimates. Progress may move backward on a retried part; acknowledged parts are the durable baseline. A bounded worker pool uploads at most the configured part concurrency.

Network/expired-URL failures stop with an explicit retry path. Retry requests fresh authorized URLs and preserves session/part identity. Server session status reconciles remote multipart parts after refresh. The browser cannot silently retain permission to read a local file after reload: the user must reselect the original file, and its size/checksum must match before resume. No signed URL or secret is persisted in browser storage.

Unmount/account/project changes cancel local requests and guard obsolete async replies. They do not falsely claim that the remote session was aborted. Cancellation explicitly resolves through the server and follows the conservative accounting policy in [MEDIA_STORAGE.md](MEDIA_STORAGE.md).

## Application integration

The wizard persists `sourceAssetId` through an additive schema-version-1 extension. Legacy filename-only documents still load, but cannot satisfy new uploaded-source eligibility. A source is replaced only after the new transfer completes; the earlier reference remains available for history/duplicates. Existing project row locks, expected revisions, CSRF, recovery and autosave remain authoritative.

Native video/audio/image preview uses short-lived authorized final-object GET URLs on the separate object-storage origin. Refresh preserves playback position where the browser can resume. Storage provides range requests; the API is not a video buffering proxy. Unsupported containers/codecs receive an explicit Phase 3 proxy-generation message. No FFmpeg, FFprobe, scanner, Remotion or AI processing runs in this phase.

## Phase 3A follow-on boundary

Upload completion remains separate from media probing. The media library can explicitly request an owner-authorized media_probe job; no automatic probe changes Phase2D transfer readiness or autosave contracts. The standalone worker resolves only linked eligible original IDs, pins storage ETag/size/checksum and stores verified probe metadata transactionally. The storage streaming interface now accepts an optional AbortSignal so a total processing deadline/cancel stops in-flight object retrieval. This does not add derivative generation or upload cleanup. See MEDIA_PROBE and PROCESSING_SECURITY.
