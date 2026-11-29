# Project and media API contracts

All paths are under `/api/v1/projects`. Authentication is the existing PostgreSQL session cookie. Every mutation also requires `X-CSRF-Token` matching `capdub_csrf` and a UUID `Idempotency-Key`. Every content/lifecycle mutation includes a positive integer `expectedRevision`. Owner identity comes only from the authenticated session; `ownerId` in input is rejected.

| Method | Path | Body/result |
|---|---|---|
| POST | `/` | `{title,type,description?}` → 201 detail |
| GET | `/` | paginated list |
| GET | `/:id` | detail including settings and draft |
| PATCH | `/:id` | `{expectedRevision,title?,description?,status?}` → detail |
| POST | `/:id/duplicate` | `{expectedRevision,title?}` → 201 new detail |
| POST | `/:id/archive` | `{expectedRevision}` → detail |
| POST | `/:id/unarchive` | `{expectedRevision}` → detail |
| DELETE | `/:id` | `{expectedRevision}` → soft-deleted detail |
| POST | `/:id/restore` | `{expectedRevision}` → restored detail |
| POST | `/:id/opened` | `{}` → `{project}`; updates lastOpenedAt without a content revision |
| GET | `/:id/draft` | detail |
| PUT | `/:id/draft` | shared `SaveDraft` → detail |
| GET | `/:id/revisions` | `{revisions:[{revision,createdAt}]}` newest first |
| POST | `/:id/revisions/:revision/restore` | `{expectedRevision}` → new current detail |

Detail is `{project,settings,state}`, validated by `shared/projects.ts`. `SaveDraft` is `{expectedRevision,title,description,status,settings,state}`. Lists return `{projects,total,page,pageSize}`. Dates are ISO UTC strings. IDs are UUIDs. Titles are trimmed and 1–160 characters; description ≤2,000; scripts ≤50,000. Request bodies are limited to 1 MiB. Unknown input fields fail validation.

## Listing

`page` defaults to 1; `pageSize` defaults to 20, maximum 100. `view=recent|all|archived|trash`; `search` is a case-insensitive literal title substring, maximum 160 characters. `type` is one of the five project types; `status=draft|in_progress|ready`. `sort=updated|created|title|opened`, `direction=asc|desc`. UUID is the stable tie-breaker and null open dates sort last. Dashboard Recent uses bounded paginated active projects ordered by selected recency. Archived/trash are separate views; All excludes archived/deleted.

## Concurrency and replay

Writes run in transactions with owner-scoped project row locks. A stale expected revision returns 409 `REVISION_CONFLICT`, without changing the draft. Idempotency is scoped by authenticated user and UUID key, locked with a PostgreSQL transaction advisory lock, and records the method/path/body fingerprint plus response atomically. Same key and same request replay the original response; changed payload/path returns 409 `IDEMPOTENCY_CONFLICT`. Retain the same key on uncertain-network retry; use a new key after explicit conflict resolution. Replay records are retained with the owner until a separately approved cleanup policy is introduced; deleting them early weakens retry guarantees.

## Access/lifecycle and errors

Every project read, list, revision, draft, lifecycle, duplication and save enforces ownership. Admin and Super Admin have no privacy bypass. Foreign or nonexistent IDs return identical 404 `PROJECT_NOT_FOUND`. Archived/deleted details are owner-readable; archived/deleted drafts are read-only until unarchive/restore. Restore from trash retains the pre-delete archive flag.

Stable errors include 400 `INVALID_PROJECT_BODY`, `INVALID_PROJECT_QUERY`, `INVALID_PROJECT_ID`, `INVALID_REVISION_ID`, `INVALID_IDEMPOTENCY_KEY`; 401 `UNAUTHORIZED`; 403 `CSRF_FAILED`; 404 `PROJECT_NOT_FOUND`, `REVISION_NOT_FOUND`; 409 `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `PROJECT_ARCHIVED`, `PROJECT_DELETED`, `PROJECT_NOT_ARCHIVED`, `PROJECT_NOT_DELETED`; 413 `PROJECT_BODY_TOO_LARGE`; and 429 `RATE_LIMITED`. Internal failures return a sanitized `PROJECT_INTERNAL_ERROR`, with details only in server logs.

## Phase 2D media endpoints

All endpoints require the existing authenticated session. Every write requires matching CSRF; upload initialization also requires a UUID `Idempotency-Key`. Owner identity, storage keys and provider upload IDs cannot be supplied by clients. JSON bodies are small control messages, never complete media bytes.

| Method | Path | Contract |
|---|---|---|
| GET | `/api/v1/media/config` | Provisional per-type limits, multipart geometry/concurrency, expiry and cancellation policy |
| GET | `/api/v1/media/usage` | Used/reserved/quota bytes and active-session counts |
| POST | `/api/v1/projects/:projectId/media/uploads` | `{fileName,mimeType,size,checksum}` → session/asset; checksum is canonical base64 full-file MD5 |
| POST | `/api/v1/media/uploads/:id/multipart` | `{}` → idempotently created provider multipart session |
| POST | `/api/v1/media/uploads/:id/url` | `{checksum,partNumber?}` → short-lived PUT URL, exact required headers and expiry |
| POST | `/api/v1/media/uploads/:id/parts/:partNumber` | `{etag}` → server-reconciled session/parts |
| POST | `/api/v1/media/uploads/:id/complete` | `{}` → complete asset only after provider integrity/signature verification |
| POST | `/api/v1/media/uploads/:id/abort` | `{}` → aborted session or actual completed state; quarantine notice when bytes remain charged |
| GET | `/api/v1/media/uploads/:id` | Authorized status and verified multipart parts for resume |
| GET | `/api/v1/projects/:projectId/media` | `page/pageSize` (maximum 100) → assets, sessions, usage, total and hasMore |
| GET | `/api/v1/media/:id` | Owner-private metadata, never permanent object credentials/paths |
| POST | `/api/v1/media/:id/url` | `{disposition:'inline'|'attachment'}` → authorized temporary final GET URL |
| PATCH | `/api/v1/media/:id` | `{displayName}` → sanitized renamed metadata |
| DELETE | `/api/v1/projects/:projectId/media/:assetId` | `{}` → remove relationship only if no protected project snapshot reference |
| DELETE | `/api/v1/media/:id` | `{}` → reference-checked soft deletion request; no physical purge |

Runtime schemas live in `shared/media.ts`. Transfer statuses are pending/uploading/complete/aborted/rejected; validation is pending/pending_validation/rejected. Basic signature acceptance is not malware/full-codec validation. Probe fields remain null. Signed links are bearer capabilities and must not enter logs, analytics or persisted drafts. Native storage GET supports ranges; the API does not buffer playback.

Stable media errors include `MEDIA_NOT_FOUND`, `UPLOAD_NOT_FOUND`, `INVALID_MEDIA_REQUEST`, `MEDIA_TYPE_UNSUPPORTED`, `MEDIA_TOO_LARGE`, `MEDIA_QUOTA_EXCEEDED`, `TOO_MANY_UPLOADS`, `UPLOAD_EXPIRED`, `UPLOAD_INCOMPLETE`, `UPLOAD_INTEGRITY_FAILED`, `MEDIA_SIGNATURE_REJECTED`, `PART_CHECKSUM_CONFLICT`, `MEDIA_NOT_READY`, `MEDIA_REFERENCED`, `MEDIA_NO_ACTIVE_PROJECT`, `MEDIA_COMPLETION_BUSY` and sanitized storage failures. Foreign/nonexistent identifiers share not-found behavior. Server authorization, exact size and checksum remain authoritative regardless of browser progress.


## Phase 3A processing endpoints

All require the existing authenticated session; every POST requires CSRF. Creation additionally requires UUID `Idempotency-Key`. Owner is never accepted in the strict body; Admin/Super Admin do not bypass project privacy.

| Method | Path | Contract |
|---|---|---|
| POST | `/api/v1/projects/:projectId/processing-jobs` | `{assetId,type,config?}` → 201 `{job}`; `type` is `media_probe` or one of six Phase 3B operations; eligible owner-linked source only |
| GET | `/api/v1/projects/:projectId/processing-jobs` | `page/pageSize` (max100) → `{jobs,total,page,pageSize}`, newest first |
| GET | `/api/v1/processing-jobs/:id` | `{job}` |
| GET | `/api/v1/processing-jobs/:id/results` | `{job,result}`; null until completed; probe returns metadata, generated job returns versioned manifest |
| POST | `/api/v1/processing-jobs/:id/cancel` | `{}` → `{job}`; idempotent terminal-safe cancellation |
| POST | `/api/v1/processing-jobs/:id/retry` | `{}` → `{job}` for failed retryable work only |

`shared/processing.ts` defines UUID identities, fixed type, queued/running/completed/failed/cancelling/cancelled status, progress0–100, attemptCount/maxAttempts, retryable, nullable errorCode/outputMetadata and ISO timestamps. Output metadata contains `probe`; results and `asset.codecMetadata.probe` expose normalized verified metadata. Queue IDs, lease tokens, filesystem/object paths and secrets are omitted. Missing probe fields are null, not fabricated. Poll sequentially with bounded intervals; rate-limit bucket is distinct from authentication/project requests.

Stable sanitized processing errors include invalid request, not found, active-user limit, busy, ineligible source, input/resource limits and non-retryable state. Permanent corrupt/unsupported media is distinguished from retryable infrastructure/timeouts in job errorCode/retryable. Redis downtime does not undo a committed job: database outbox retains dispatch intent until worker reconciliation. API readiness alone does not assert worker health.

## Phase 3B processing additions

Accepted job types extend to `scene_detect`, `keyframe_extract`, `thumbnail_generate`, `audio_extract`, `waveform_generate`, `proxy_generate`. Optional strict `config`: `sceneThreshold` .05–.95 (default .35), `minSceneSeconds` .2–30 (default 1), `maxScenes` integer 1–120 (default 120) apply only to scene/keyframe; `frameCount` integer 1–120 (default 12) only to keyframe; `timeUs` nonnegative safe integer microseconds (<probed duration) only to thumbnail; `audioStreamIndex` global FFprobe stream index integer 0–127 only to audio extract/waveform/proxy. Explicit audio index must identify an audio stream (`PROCESSING_AUDIO_STREAM_INVALID` otherwise); omission chooses first verified audio (or none for silent proxy). `media_probe` rejects nonempty config; other irrelevant fields are rejected. Scene/frame/thumbnail/proxy require probed video; audio extraction/waveform require probed audio. Prior positive probe, source size, workspace, duration and account-byte limits apply. Same UUID idempotency key replays only identical project/asset/type/config; changed input conflicts.

| Method | Path | Contract |
|---|---|---|
| GET | `/api/v1/processing-jobs/:id/artifacts` | `page/pageSize` (max100) → `{job,artifacts,total,page,pageSize}`; only ready objects of completed owner-linked jobs, ordered by kind/ordinal/UUID |
| GET | `/api/v1/processing-jobs/:id/artifacts/:artifactId/url` | Owner/project/source/status/reference checked, short-lived `{url,expiresAt}`; 404 for inaccessible object |

Manifest `version:1`, `configVersion:1` contains `type`, `sourceAssetId`, verified `source:{durationUs,streams,videoCodec,audioCodec,selectedAudioStreamIndex,selectedAudioStartUs}`, `config`, integer media-relative `durationUs`, `partial:false`, `artifacts` and operation-specific `scenes`, `frames` or `waveform`. Stream metadata includes nullable `startTime` in seconds; selected start is nullable microseconds, not guaranteed frame-accurate synchronization. Scene objects include `id,startUs,endUs,durationUs,method,score:null`; scene-aware keyframe `frames` include `sceneId` linking into `scenes`, while thumbnail `sceneId` is null. Public artifact descriptor is `{id,kind,ordinal,mimeType,size,checksum,metadata}` with canonical base64 MD5 checksum for consumer integrity checks, but no object key, ETag or permanent URL; scene/waveform jobs return empty artifacts. See MEDIA_ANALYSIS_MANIFEST for joins/timing. Both additional GET routes require session; POST creation/cancel/retry also require CSRF. Invalid request is 400 `INVALID_PROCESSING_REQUEST`; invalid selected stream is `PROCESSING_AUDIO_STREAM_INVALID`; out-of-range timestamp is `PROCESSING_TIME_OUT_OF_RANGE`; other source, probe/video/audio, quota/workspace and retry failures use sanitized codes. Refresh rather than persist bearer signed URLs.

## Phase 3C pipeline endpoints

All endpoints require a live session and are scoped to the session user. Admin and Super Admin roles do **not** bypass project ownership; a foreign run or project returns `404` with the same body as a nonexistent one. `POST` requires `X-CSRF-Token` and, where stated, an `Idempotency-Key` header (UUID).

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/api/v1/pipelines/catalogue` | — | `{presets:[{preset,version,requiredStages,optionalStages,stages[]}],limits}` |
| POST | `/api/v1/projects/:projectId/pipelines` | `Idempotency-Key`; `{assetId,preset,config?}` | 201 `{run,replayed,reused}` |
| GET | `/api/v1/projects/:projectId/pipelines` | `state=all|active|terminal`, `page`, `pageSize` | `{runs,total,page,pageSize,concurrency}` |
| GET | `/api/v1/pipelines` | same query, account-wide | same shape |
| GET | `/api/v1/pipelines/:id` | — | run + `stages[]` |
| GET | `/api/v1/pipelines/:id/progress` | — | identical to detail (bounded polling) |
| GET | `/api/v1/pipelines/:id/history` | — | `{runId,events[]}` |
| GET | `/api/v1/pipelines/:id/manifest` | — | `{run,manifest|null}` |
| POST | `/api/v1/pipelines/:id/cancel` | `{}` | `{run,cancelledQueued}` |
| POST | `/api/v1/pipelines/:id/retry` | `{stage?}` | `{run,retried[]}` |
| POST | `/api/v1/pipelines/:id/resume` | `{}` | `{run,retried[]}` |

`preset` is `quick_analysis`, `full_analysis` or `audio_preparation`. `config` accepts only the overrides the selected preset advertises (`sceneThreshold`, `minSceneSeconds`, `maxScenes`, `frameCount`, `audioStreamIndex`); anything else is `INVALID_PIPELINE_CONFIG`.

`run` carries `{id,projectId,assetId,preset,presetVersion,state,progress,currentStage,indeterminate,projectTitle,sourceName,requiredStages,optionalStages,counts,config,createdAt,startedAt,completedAt,cancelRequestedAt,elapsedMs,estimatedRemainingMs,failure,manifestId,reusedFromRunId,stageCount}`. Each stage carries `{key,kind,ordinal,required,weight,state,jobId,jobType,progress,indeterminate,errorCode,retryable,dependsOn,startedAt,completedAt,durationMs}`. `estimatedRemainingMs` is `null` until at least two measured stages exist. Object keys, bucket names, lease tokens, worker paths and credentials are never returned.

### Error codes

| Status | Code | Meaning |
|---|---|---|
| 400 | `INVALID_PIPELINE_REQUEST` | Malformed body, bad UUID, unknown preset |
| 400 | `INVALID_PIPELINE_CONFIG` | Override not supported by the preset |
| 401 | `UNAUTHORIZED` | No live session |
| 403 | `CSRF_FAILED` | Missing/mismatched CSRF token |
| 404 | `PIPELINE_NOT_FOUND` | Run absent, foreign, or unlinked from a live project/source |
| 404 | `PROJECT_NOT_FOUND` | Project absent, foreign, archived or deleted |
| 404 | `MEDIA_NOT_FOUND` | Asset absent, foreign, or not linked to this project |
| 409 | `PIPELINE_ACTIVE_LIMIT` | Another run for this owner is queued/running/cancelling |
| 409 | `PIPELINE_NOT_CANCELLABLE` | Run already terminal |
| 409 | `PIPELINE_NOT_RETRYABLE` | Run is neither failed nor resumable |
| 409 | `PIPELINE_NO_ELIGIBLE_STAGES` | No failed stage matches the retry selection |
| 409 | `MEDIA_NOT_READY` | Source incomplete, unvalidated or deleted |
| 409 | `MEDIA_QUOTA_EXCEEDED` | Generated-byte reservation would exceed quota |
| 409 | `IDEMPOTENCY_CONFLICT` | Same key reused for a different preset/config/source |
| 429 | `RATE_LIMITED` | Bucket exceeded (120/min per source address, unchanged) |
| 503 | `PIPELINE_QUEUE_FULL` | Global queued-run capacity reached |
| 503 | `PIPELINE_BUSY` | Database lock/admission contention; retry with `Retry-After` |
| 503 | `WORKSPACE_DISK_LOW` / `WORKSPACE_QUOTA_EXCEEDED` | Host resource admission refused the stage |

The response envelope is always `{error: CODE}` for failures and the documented object for success; no stack traces or infrastructure identifiers are exposed.

## Phase 4A AI provider gateway

Administration requires `super_admin`; `admin` and `user` receive 403 regardless of client state. CSRF is required on every mutation. See AI_PROVIDER_GATEWAY for credential formats, SSRF policy and configuration defaults.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/v1/admin/ai/catalogue` | — | `{protocols, capabilities, implementedCapabilities}` |
| GET | `/api/v1/admin/ai/providers` | — | `{providers}` |
| POST | `/api/v1/admin/ai/providers` | `{name, protocol, baseUrl, apiKey?, providerType?, enabled?, connectTimeoutMs?, requestTimeoutMs?, maxRetries?}` | 201 `{provider}` |
| PATCH | `/api/v1/admin/ai/providers/:id` | partial provider fields | `{provider}` |
| PUT | `/api/v1/admin/ai/providers/:id/credential` | `{apiKey}` | `{provider}` |
| DELETE | `/api/v1/admin/ai/providers/:id/credential` | `{}` | `{provider}` |
| DELETE | `/api/v1/admin/ai/providers/:id` | `{}` | 204 |
| POST | `/api/v1/admin/ai/providers/:id/test` | `{}` | `{result}` |
| GET | `/api/v1/admin/ai/providers/:id/health` | — | `{checks}` |
| GET | `/api/v1/admin/ai/models?providerId=` | — | `{models}` |
| POST | `/api/v1/admin/ai/providers/:id/models` | `{modelId, displayName, capabilities, enabled?, contextWindow?, maxOutputTokens?, inputCostPerMillion?, outputCostPerMillion?, pricingCurrency?, priority?}` | 201 `{model}` |
| PATCH | `/api/v1/admin/ai/models/:id` | partial model fields | `{model}` |
| DELETE | `/api/v1/admin/ai/models/:id` | `{}` | 204 |
| GET | `/api/v1/admin/ai/routes` | — | `{routes}` |
| PUT | `/api/v1/admin/ai/routes` | `{purpose, primaryModelId, fallbackModelId?, fallbackAuthorized?, enabled?}` | `{route}` |
| GET | `/api/v1/admin/ai/routes/preview?purpose=` | — | `{purpose, candidates}` (empty when unrouted) |
| GET | `/api/v1/admin/ai/usage?window=24h\|7d\|30d` | — | `{summary}` |
| POST | `/api/v1/ai/generate` | `{purpose, messages, temperature?, maxOutputTokens?, jsonSchema?, correlationId?}` | `{result}` |

`provider` never contains the credential plaintext: only `credentialMask`, `credentialUpdatedAt` and `credentialVersion`. `result` carries `{text, structured, providerId, providerName, modelId, protocol, usage, estimatedCostUsd, usageSource, attemptCount, correlationId, durationMs}`. `estimatedCostUsd` is `null` when the operator has not configured pricing; it is never zero-by-default.

Stable errors:

| Status | Code | Meaning |
|---|---|---|
| 400 | `INVALID_AI_REQUEST` | Malformed body, bad UUID, invalid enum |
| 400 | `AI_REQUEST_INVALID` | Generation request failed its own schema (size, roles, JSON-schema pairing) |
| 400 | `AI_CAPABILITY_UNSUPPORTED` | Model or protocol cannot execute the routed capability |
| 403 | `FORBIDDEN` | Caller is not Super Admin |
| 404 | `AI_PROVIDER_NOT_FOUND` / `AI_MODEL_NOT_FOUND` | Identifier absent |
| 409 | `AI_CANCELLED` | Client disconnected or call aborted |
| 429 | `AI_RATE_LIMITED` | Upstream rate limit (retryable) |
| 429 | `AI_BUDGET_EXCEEDED` | Configured spending guard tripped |
| 503 | `AI_ROUTE_UNAVAILABLE` | Purpose has no enabled route, or no live candidate |
| 503 | `AI_CREDENTIAL_UNAVAILABLE` / `AI_CREDENTIAL_INVALID` | Credential cannot be decrypted, is missing, or was rejected |
| 503 | `AI_DESTINATION_BLOCKED` | SSRF policy refused the resolved destination |
| 503 | `AI_RESPONSE_INVALID` | Upstream body was oversized, unparseable or the wrong shape |
| 503 | `AI_TIMEOUT` / `AI_PROVIDER_ERROR` | Transport failure (retryability recorded in usage) |
| 503 | `AI_PROVIDER_DISABLED` | Kill switch is on |
| 503 | `AI_CAPABILITY_NOT_IMPLEMENTED` | Capability is an interface only in this phase |

## Phase 4B transcription endpoints

Authenticated owner-only collection: `/api/v1/projects/:projectId/transcriptions` (`POST` consented start, `GET` list) and `/estimate` (`GET`). Run resource `/api/v1/transcriptions/:id` supports status, `/progress`, `/cancel`, `/retry`, `/resume`, `/chunks/:chunkId/retry`, `/versions`, `/segments`, `/segments/:segmentId` (`PATCH` with optimistic revision), `/versions/:versionId/restore`, and `/export?format=srt|vtt|txt|json&version=N`. Writes require CSRF; roles never bypass project ownership. Start takes `pipelineRunId`, `language`, literal `consent:true`, and the shown `expectedProviderId`. Provider requests are asynchronous. A post-send timeout/cancellation can become `outcome_unknown`; explicit retry can incur another charge. See `TRANSCRIPT_SCHEMA.md` and `TRANSCRIPTION_COST_AND_PRIVACY.md`.
