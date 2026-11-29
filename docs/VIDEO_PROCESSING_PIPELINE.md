# Cap & Dub Video Processing Pipeline

## Goals

Provide a durable pipeline for upload, media inspection, normalization, transcription, translation, recap generation, voice/dubbing, composition, render, export, and retention. Every stage must be asynchronous, observable, retryable where safe, and attributable to a project version.

## Implemented Phase 3A boundary

Only `media_probe` is approved/implemented here. It uses owner-authorized private originals, durable PostgreSQL jobs/outbox and a standalone non-root Redis/BullMQ worker with fixed sandboxed FFprobe commands, verified nullable metadata, bounded resources, retry/cancel/recovery and compact bilingual status UI. Malware scanning, normalization, scene detection, extraction, thumbnails, proxy transcoding, AI/captions/voice, Remotion/rendering and billing below remain future planning. See MEDIA_PROBE, JOB_QUEUE_ARCHITECTURE, PROCESSING_SECURITY, RESOURCE_LIMITS and PHASE_3A_REPORT for implemented contracts and executed evidence. Do not read the canonical future diagram as current service topology.


## Canonical stages

```mermaid
stateDiagram-v2
  [*] --> Uploading
  Uploading --> Scanning
  Scanning --> Rejected
  Scanning --> Probing
  Probing --> Normalizing
  Normalizing --> Ready
  Ready --> Transcribing
  Transcribing --> Translating
  Translating --> Scripted
  Scripted --> VoiceGenerating
  VoiceGenerating --> Composing
  Composing --> Rendering
  Rendering --> Exported
  Transcribing --> Failed
  Translating --> Failed
  VoiceGenerating --> Failed
  Rendering --> Failed
  Failed --> Retrying
  Retrying --> Transcribing
  Retrying --> Rendering
  Rejected --> [*]
  Exported --> [*]
```

The actual implementation should use explicit job types rather than one mutable status field. A project can have multiple source and output versions.

## Stage contracts

### 1. Upload

The API creates an asset upload session after authorization and quota checks. The browser uploads directly to a private bucket using short-lived multipart URLs. Completion includes checksum and part manifest. The API records an immutable object key and transitions the asset to scanning.

Controls: maximum bytes, allowed extension and detected media type, upload expiration, workspace ownership, resumability, rate limit, and cancellation.

### 2. Scan and probe

A sandboxed scanner checks for malware. FFprobe reads duration, dimensions, streams, codecs, frame rate, rotation, and audio channels. Client claims are never trusted. Rejected objects remain quarantined until retention cleanup.

### 3. Normalize

FFmpeg creates a deterministic mezzanine format for downstream processing. Preserve source metadata separately. Normalize timestamps, rotation, audio sample rate, channel layout, and variable frame rate according to documented policy. Store command version and media hash.

### 4. Transcribe

A transcription adapter accepts an asset reference and source-language hint, then returns timestamped segments and words with provider/model metadata and confidence. The normalized transcript is stored independently from provider response shape.

### 5. Translate and script

Translation creates a target-language track linked to the source transcript. Movie recap generation takes approved transcript/context plus user instructions and returns a versioned draft with provenance. Human edits are first-class and must not be overwritten by regeneration.

### 6. Voice and dubbing

A voice adapter generates audio from approved text chunks. Normalize loudness, sample rate, silence, and channel layout. Store chunk alignment and a derived full track. Dubbing may require time-stretch or rewrite decisions; those decisions must be explicit and reviewable.

### 7. Composition

The editor writes a canonical composition document containing source clips, media layers, caption cues, voice/audio tracks, transitions, overlays, output settings, and schema version. Composition references asset IDs and immutable artifact versions, not local file paths.

### 8. Render and export

A render job pins the composition version, source artifact versions, output settings, code version, and provider metadata. Remotion produces frame-based graphics and composition output; FFmpeg handles muxing, normalization, and final container validation where required. The output is uploaded to private storage and exposed through an expiring signed URL.

## Job model

Each job includes:

- `id`, `workspaceId`, `projectId`, `type`, `inputVersion`, `state`.
- `idempotencyKey`, `attempt`, `maxAttempts`, `progress`, `stage`.
- `createdAt`, `startedAt`, `completedAt`, `heartbeatAt`.
- Stable `errorCode`, safe `errorDetails`, provider metadata, and output artifact IDs.

Never retry non-idempotent provider calls without a provider request key or reconciliation step. Reserve credits before expensive work and release unused reservations on terminal failure.

## Queue policy

Use separate queues or concurrency pools for upload processing, CPU media work, AI calls, and rendering. Apply per-workspace and per-provider rate limits. A worker heartbeat and lease timeout allow recovery after process failure. Cancellation is cooperative and must preserve a clear terminal state.

## Quality gates

- Input: verified file type, checksum, scan result, metadata.
- Transcript: duration and segment bounds within source duration.
- Translation: source linkage and nonempty approved content.
- Voice: valid duration, sample rate, loudness, and alignment.
- Composition: schema validation and all references resolvable.
- Render: output probe, duration, stream presence, codec/container policy, and checksum.

## Storage layout

```text
workspaces/{workspaceId}/projects/{projectId}/assets/raw/{assetId}
workspaces/{workspaceId}/projects/{projectId}/assets/derived/{artifactId}
workspaces/{workspaceId}/projects/{projectId}/renders/{renderId}/output.mp4
workspaces/{workspaceId}/projects/{projectId}/renders/{renderId}/manifest.json
```

Keys are opaque IDs. Never use user-supplied filenames as paths. Apply lifecycle rules to temporary artifacts, quarantined files, failed intermediates, and expired exports.

## Failure and recovery

Every UI-visible failure has a stable code, localized message, retry policy, and support correlation ID. Failed jobs retain enough metadata to diagnose without exposing raw provider secrets. Worker restarts must not produce duplicate outputs or double-charge credits.

## Initial infrastructure estimate

These are planning ranges, not commitments. Actual sizing depends on source duration, concurrency, provider latency, and retention.

| Environment | API | Database | Queue | Storage | Workers |
|---|---|---|---|---|---|
| Development | 1 small container | shared small PostgreSQL | shared Redis | dev bucket | 1 CPU worker |
| Beta | 2 API replicas | 2-4 vCPU managed PostgreSQL | managed Redis | private S3 with lifecycle | 2-4 CPU workers |
| Production start | 2-4 API replicas | 4-8 vCPU HA PostgreSQL | HA Redis | versioned private bucket | autoscaled CPU workers; GPU only if measured |

Keep raw media and render outputs outside the API filesystem. Budget storage and egress separately from compute because video downloads can dominate cost.
