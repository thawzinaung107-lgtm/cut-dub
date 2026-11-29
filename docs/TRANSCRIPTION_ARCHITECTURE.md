# Transcription architecture

## Data flow

1. An authenticated owner selects a completed Phase 3C pipeline run.
2. The server fetches `/api/v1/pipelines/:id/manifest` and validates the version-2 manifest, source fingerprint, selected audio stream, duration, and private audio artifact reference.
3. The chunk planner derives a deterministic partition of the source timeline. The owned ranges are contiguous and gap-free; request ranges may overlap at both edges.
4. A worker reads only the current chunk's own byte range of the pinned private artifact version (`server/transcription/audio.ts`), wraps it in a canonical WAVE header, and records run/chunk/provider-attempt state. It never trusts a client-supplied object key, and it never reads the whole artifact or the source movie for one chunk.
5. An adapter validates and normalizes the provider response. Segment/word times are mapped from request-relative seconds to source-relative integer microseconds against the frame-aligned slice that was actually sent.
6. When the last chunk commits, `server/transcription/merge.ts` assigns every segment to exactly one owning chunk by its midpoint, clamps it to that chunk's request span, collapses only provable duplicate copies, and flags unresolved boundary ambiguity. The assembled transcript and the terminal run state are written in the same fenced transaction, so a run never reports `completed` before its transcript is readable.
7. The API exposes paginated segments/progress and deterministic exports. The UI seeks the original source rather than rewriting media.

## Boundaries

`shared/ai.ts` owns capability and request vocabulary. `shared/pipeline.ts` owns the verified source manifest and local readiness; readiness means that local audio exists, not that a provider is configured or that transcription will succeed. `server/ai/transcription-adapters.ts` owns wire formats and provider error classification. `server/transcription/chunking.ts` owns bounded timing math. The transcription schema/service owns persistence, authorization, versions, edits, and idempotency. Export code is pure and has no storage or provider dependency.

No provider SDK is required by the adapter boundary. HTTP calls are destination-policy checked, redirects are rejected, credentials are supplied only in request headers, response bodies are size-bounded, and cancellation/timeout are explicit. A network failure is not treated as a successful transcript.

## Manifest contract

The request uses the Phase 3C v2 manifest's `runId`, `source.assetId`, integer-microsecond `durationUs`, `selectedAudioStreamIndex`, and `audio.artifactId`/stream metadata. It records the request contract version and requires `speech_to_text` with segment timestamps. The manifest is an input provenance record, not a transcript store: it contains no transcript text or confidence claim.

A safe preview keeps the bucket private and uses a short-lived authorized URL or server-mediated stream. It must not publish an object key, source fingerprint, provider key, or bearer URL in HTML, logs, analytics, or persistent drafts.

## Failure and recovery

Run and chunk state are durable so a worker can resume without re-running committed chunks. Retryable transport/rate-limit/server/timeout outcomes are bounded; credential, malformed-response, unsupported-protocol, authorization, and invalid-input failures are not retried blindly. Cancellation is cooperative and fenced by the worker's ownership/attempt identity. If the provider outcome cannot be known, the run records `outcome_unknown` rather than guessing.

Rollback uses `rollback/phase-4a-before-4b`; application rollback retains data and private objects. No destructive migration rollback or bucket purge is part of this phase.

## Verified in this phase

Isolated migration and API runs, deterministic provider-wire fixtures against a local mock provider, the end-to-end worker path (create -> claim -> slice -> adapter -> commit -> merge -> export), and local CPU benchmarks all run. Numbers and their limits are in `docs/TRANSCRIPTION_BENCHMARKS.md`.

## Still pending

No commercial transcription provider was called. Real-account latency, billed cost, chunk-boundary accuracy on real speech, long-audio runs against a live provider, and production capacity remain unmeasured and are not claimed here.
