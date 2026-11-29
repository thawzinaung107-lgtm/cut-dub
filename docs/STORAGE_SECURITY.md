# Storage security — Phase 2D

## Implemented boundary and remaining risk

All API media access derives identity from the existing database session. Mutations require CSRF; initialization additionally requires replay identity. Projects, assets, upload sessions and parts are independently owner-authorized. Admin roles do not bypass project/media privacy. Foreign and absent identifiers use the same not-found behavior.

Private storage is required. Keys are opaque server-generated IDs; original names never form object paths. Application requests cannot supply arbitrary object keys, upload IDs, endpoints or owner fields. Storage credentials live only in server configuration. Browser presigned URLs are limited bearer capabilities, not permanent credentials; their query string includes the public signing key identifier and must still be treated as sensitive. No secret access key or general bucket access is returned.

## Signed upload safety

- Restrict operation, random staging key, expiry, content length and checksum; authorize part numbers against session geometry.
- Keep the final accepted key outside all browser-write capabilities.
- Verify provider HEAD size, signature bytes and streaming full-file MD5 at completion.
- Pin source ETag during copy. Recover ambiguous completion using session/final metadata rather than replaying quota consumption.
- Per-account reservations prevent concurrent quota overflow; bounded active sessions, part concurrency and completion admission limit resource pressure.
- Cancel/expiry are not immediate capability revocation. Issued single PUTs can remain in flight and therefore retain conservative quarantine charges.

A checksum detects accidental corruption; MD5 is not a collision-resistant malware/content-authenticity proof. File signatures are shallow format checks. Deliberately malicious but format-valid media remains possible until isolated probing/scanning is approved.

## Permitted formats

Video MP4/MOV/MKV/WebM; audio MP3/WAV/M4A; images PNG/JPEG/WebP. Extensions and declared MIME must agree with the allowlist; recognizable signatures are checked server-side. HTML, SVG, executable files and unsupported content are rejected. Containers do not establish codec playability, duration or safe decoding.

Native preview is restricted to accepted recognized media types using trusted MIME on an isolated object-storage origin. Download names are sanitized and content disposition controlled. Do not serve arbitrary uploads as same-origin application documents. Do not enable public bucket websites, public development URLs or public listing.

## CORS and exposure

Set exact application origins, never wildcard production origins. Only required GET/HEAD/PUT methods and Content-Type/Content-MD5/Range headers are allowed; expose ETag, Content-Length, Content-Range and Accept-Ranges where needed. CORS is browser policy, not authorization; signed capabilities remain bearer tokens outside browsers.

The isolated local S3 service binds only to loopback; its administrative console is disabled. Local browser review needs an SSH tunnel for both frontend and object-storage ports. Never solve CORS by publishing the bucket or forwarding storage credentials through Vite variables.

## Logging and operations

Never log signed URLs, credentials, raw file bytes, captured mail links or browser recovery scripts. Use sanitized internal error codes; SDK error requests may contain credential-bearing URLs and must not be serialized to user responses. Storage activity includes opaque identifiers and safe event metadata only.

No scheduled production deletion, bucket lifecycle purge, malware scanning, codec probing, media transcoding or production R2 verification is implied. Proposed retention and reconciliation are separated in [MEDIA_STORAGE.md](MEDIA_STORAGE.md). Local integration evidence belongs in [PHASE_2D_REPORT.md](PHASE_2D_REPORT.md).

## Phase 3A probing extension

Real codec/container inspection is now an explicit standalone media_probe job, not implicit upload safety. Non-root worker retrieval reauthorizes database-linked source IDs and pins immutable object ETag/bytes/checksum; cancellation aborts the provider stream. Fixed FFprobe arguments run without storage credentials inside private filesystem/network namespaces. Metadata probing is not malware scanning, full decoding or proof of complete exploit resistance. No derived-media object, retention scheduler or physical purge is introduced. See PROCESSING_SECURITY and PHASE_3A_REPORT.

## Phase 3C generated-artifact accounting and workspace reuse

Phase 3C adds no new storage provider or credential path. It adds one worker-local cache and keeps the existing reservation model:

- `server/processing/workspace.ts` caches a **checksum-verified** source copy under the worker's private `PROCESSING_WORKSPACE_ROOT`, keyed by owner + object key + ETag + size + MD5 checksum. Every reuse re-checks the private object with `head`: an absent object is a retryable `STORAGE_UNAVAILABLE` and drops the cached copy; a present object whose size or ETag no longer matches the recorded identity is a permanent `STORAGE_INTEGRITY_FAILED`. A cached copy therefore never outlives or misrepresents its source. Entries are never shared across owners, are bounded by `PROCESSING_SOURCE_CACHE_BYTES` (default 2 GiB), expire after `PROCESSING_SOURCE_CACHE_TTL_MS` (default 120 s), are reference-counted so a cancelled stage cannot delete a copy in use, and are purged at worker start and stop. A cache hit is re-checked against the on-disk size before use.
- Waveform generation can reuse the run's own completed `audio` artifact. It streams that object with a size bound, re-verifies its MD5, and only then parses a 16 kHz mono 16-bit PCM payload. Anything unexpected (wrong MIME, wrong format, checksum mismatch) falls back to decoding the source; it never trusts the artifact blindly.
- Generated objects keep their Phase 3B owner-private `final/<owner>/<job>/<attempt>/<kind>/<ordinal>` keys and remain inaccessible without an owner-authorized signed URL. No signed URL is stored in the version-2 manifest.
- Reservations are unchanged: estimate-before-create, settle-to-actual on publish, release on terminal failure/cancellation, and re-reserve on explicit retry. A reused pipeline run creates no new reservation and copies no object.
- Cancellation still terminates the sandboxed process group; a cancelled or failed run publishes no manifest and no ready artifact.

Verified controls carried over unchanged: non-root worker (root is refused), bubblewrap filesystem/network namespaces, fixed FFmpeg/FFprobe argument arrays with no user-supplied flags, `prlimit` address-space/CPU/fd/process ceilings, bounded stdout/stderr, per-attempt timeout, kill escalation, fenced leases with database heartbeat, and graceful shutdown. The worker still has no storage write capability except streaming generated uploads through the application adapter.
