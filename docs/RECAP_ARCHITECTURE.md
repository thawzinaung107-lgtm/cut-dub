# Recap script generation — Phase 4D

## Module boundaries

- `shared/recap.ts`: version-1 request, language/style/length, script line, revision, state and edit contracts.
- `server/ai/recap-adapters.ts`: dedicated chat-completions JSON contract and deterministic `MOCK_RECAP` adapter. Provider authority is limited to narration text and source references.
- `server/ai/gateway.ts`: enabled primary-route admission, pinned non-secret provider/model/endpoint/pricing/limit/version snapshot, current kill-switch checks and exactly one adapter invocation per durable attempt.
- `server/recap/{schema,service}.ts`: authorization, source resolution, admission, idempotency aliases, immutable revision publication and optimistic editing.
- `server/recap/batching.ts`: deterministic bounded source partitions.
- `server/recap/{queue,worker,index}.ts`: PostgreSQL intent, BullMQ delivery, fenced leases, heartbeat, conservative retries and startup/periodic recovery.
- `server/recap/accounting.ts`: reserve before send and atomic usage/settlement, using the existing shared accounting advisory lock.
- `server/recap/{routes,export}.ts`: owner-scoped HTTP and deterministic selected-version plain text.
- `src/components/RecapPanel.tsx`, `src/lib/{recap,recapLocale}.ts`, `src/locales/{en,my}/recap.json`: Transcript Studio controls and deferred bilingual locale namespace.

Migration `0011_phase4d_recap.sql` adds recap runs, pinned source segments, idempotency-key aliases, batches, attempts, reservations, versions, lines, outbox and events. It extends the AI catalogue/route/usage closed checks with capability and purpose `recap`, preserving earlier meanings. Earlier migration files are unchanged.

## Source and generation contract

Admission pins exactly one document: `sourceKind` (`transcript` or `translation`), `sourceRunId` and `sourceVersionId`. Transcript input requires a completed/completed-with-warnings run and a published revision. Translation input requires a completed run and sealed revision, with its originating transcript association still valid. Any published immutable historical revision may be explicitly selected; the current active pointer does not rewrite a recap's source.

Owner, live project, original asset ownership and project-media association are checked at admission, reads and execution. Roles never bypass ownership. The engine derives source language from the selected transcript metadata or translation target language, then copies selected segment IDs, text, ordinals and integer-microsecond timings. Translation source references identify translation output segment rows, not their originating transcript rows. Later source edits leave the recap snapshot unchanged.

Requests require explicit provider consent and an acknowledged `expectedProviderId`, a target language, style and length. Language metadata uses canonical lowercase BCP-47-ish tags, with `en` and `my` first-class in UI and generic codes supported; `und` can describe unknown source language. Same-language recap is valid. Styles are closed to `neutral`, `engaging`, `dramatic`, default `neutral`. Lengths are closed to `short`, `standard`, `detailed`, default `standard`.

Every run pins contract, adapter and prompt version 1, provider/model audit names, IDs, protocol, destination, configured USD token prices, context/output limits, source checksum and generation settings. Secrets are decrypted only at execution and excluded from DTOs, snapshots, exports and error messages. Provider destination/model/protocol changes refuse rather than silently reroute. Source dialogue is untrusted data in a separate user JSON message, never an instruction.

## Batching and assembly

Input is limited to 100,000 source segments. Each batch contains at most 32 consecutive source segments and 32,768 UTF-8 source JSON bytes, fits the adapter's serialized input-byte ceiling and configured context/output allowance, and carries its own immutable checksum. A single segment that cannot fit is rejected before dispatch with `RECAP_PROVIDER_LIMIT`; no truncation or implicit splitting occurs.

Output limits apply **per source batch**:

| Length | Maximum lines | Maximum total narration characters |
|---|---:|---:|
| short | 4 | 2,000 |
| standard | 8 | 4,000 |
| detailed | 16 | 8,000 |

A successful batch contains at least one line. Each line records nonblank text, unique `sourceSegmentIds` within that batch, and `grounding`. `source` requires at least one reference; `connective` requires none. Invalid grounding, unknown/duplicate references, extra fields, malformed output or excessive size are refused. The engine cannot certify semantic truthfulness merely from valid references.

Final assembly concatenates completed batches in source-range order, preserving provider line order within each batch and assigning contiguous zero-based ordinals. Exactly one machine script version is published atomically with successful terminal completion. Timing is advisory: SQL derives each grounded line's minimum referenced start and maximum referenced end; connective lines have null timings. No source timing is changed, and no voice alignment is performed.

The short/standard/detailed choice bounds local output density, not a fixed global duration or word count. A many-batch source can produce proportionally more lines. Independent batches do not provide whole-movie narrative planning or cross-batch deduplication.

## Durable execution and accounting

Admission serializes by owner. Reusing `(owner, Idempotency-Key)` with different normalized request input returns `IDEMPOTENCY_CONFLICT`. An equivalent semantic execution under another key aliases the existing run, including its output, attempts and accounting; identity includes the pinned source/checksum, language, style, length and resolved provider snapshot. Only one active recap run per owner is admitted.

Redis carries only `{runId,generation}`. PostgreSQL is authoritative. A claim acquires a renewable lease and token, prepares an attempt and reserves cost, then commits a durable sent marker before the one gateway call. Result, unique usage link, settlement, batch completion, next dispatch intent and final publication are fenced by that lease. Stale or duplicate deliveries cannot call again or publish a second script. The reconciler repairs lost Redis delivery; startup reconciliation also recovers expired leases.

A definitive rate-limit rejection can retry with bounded exponential delay, at most three attempts. Pre-send failures can be retried after correction while retaining completed neighboring batches. Sent timeouts, malformed success, network interruption, server failure and expired sent leases become `outcome_unknown`, settle conservatively and cannot be blindly retried, manually or automatically. This is conservative at-most-once dispatch for uncertain work, not a guarantee of exactly-once commercial charging. A crash between the sent marker and actual transport may require operator investigation.

Internal accounting uses configured USD per-million-token prices and integer micro-USD arithmetic. Reservation estimates use serialized UTF-8 request bytes, prompt overhead and the configured output-token cap. Reported token usage reconciles against the pinned price; missing usage retains the estimate. Unknown outcomes retain the full reservation; proven unsent work and definitive rate-limit rejections release it. Every durable attempt links at most one `ai_request_usage` row with purpose/capability `recap`. Transcription, translation and recap admissions include all three domains' outstanding reservations under the existing shared advisory lock. No customer balances, billing, payments or real-money features exist.

## Revisions and editing

Machine version 1 has provenance `provider`, with full generated-draft metadata available through the run's immutable provider snapshot and version pins. Manual edits require `expectedVersion` equal to the active revision, lock the run, publish a complete new immutable snapshot, record provenance `manual` and `created_by`, and advance the active pointer. Stale editors receive `RECAP_VERSION_CONFLICT`.

Supported operations are text replacement, insertion at a zero-based index, deletion by line ID and reordering by the complete current line-ID permutation. Line identities remain stable across copied revisions; inserted lines receive new IDs. Manual insertions must declare grounding and valid references. UI insertions are connective lines. Earlier revisions remain readable/selectable without restoration. SQL guards prevent line/version/source snapshot mutation and insertion into sealed output, and pin run identity. Parent lifecycle cascades remain compatible; no retention automation is introduced.

The panel preserves unsaved drafts while mounted, including polling and locale/revision changes. Reload restores saved revisions; unsaved drafts do not persist across leaving the workspace or reload.

## HTTP API

All routes require authentication and rate limits. Writes also require CSRF. Owner privacy applies to exports, history and mutation routes as well as run reads.

| Method | Path | Result |
|---|---|---|
| GET | `/api/v1/projects/:projectId/recaps/provider-preview` | Provider/model disclosure; no reservation/transmission |
| POST | `/api/v1/projects/:projectId/recaps` | Consented admission with UUID `Idempotency-Key` |
| GET | `/api/v1/projects/:projectId/recaps` | Paginated runs; optional `sourceKind`, `sourceRunId`, `state` |
| GET | `/api/v1/recaps/:id` or `/progress` | Durable state and audit metadata |
| POST | `/api/v1/recaps/:id/cancel` or `/retry` | Cancellation or safe pre-send/rejected retry |
| GET | `/api/v1/recaps/:id/versions` | Immutable revision history |
| GET | `/api/v1/recaps/:id/lines?version=N&page=1&pageSize=50` | Selected-version paginated lines |
| PATCH | `/api/v1/recaps/:id/lines` | One edit operation, complete new version |
| GET | `/api/v1/recaps/:id/export?version=N` | Selected-version `.txt` download |

Edit examples:

```json
{"op":"text","lineId":"<uuid>","text":"Edited narration","expectedVersion":1}
{"op":"insert","index":1,"text":"Meanwhile…","sourceSegmentIds":[],"grounding":"connective","expectedVersion":2}
{"op":"delete","lineId":"<uuid>","expectedVersion":3}
{"op":"reorder","lineIds":["<uuid>","<uuid>"],"expectedVersion":4}
```

Plain-text format is stable UTF-8 without a BOM: narration paragraphs in selected ordinal order, one blank LF-separated line between paragraphs, final LF. Control characters, embedded line breaks and Unicode line/paragraph separators become spaces; text is trimmed. No provenance, numbering, timestamps, secrets or source text is injected into the narration export. Empty manually edited scripts export a final LF. Exports are generated on demand, with no duplicate storage asset.

Stable codes are listed in `shared/recap.ts` and localized in English/Myanmar. Raw provider response bodies are never exposed to the UI.

## Configuration and recovery operation

Start the standalone consumer with `npm run worker:recap`. No service units are installed or changed by this phase.

| Variable | Default |
|---|---|
| `RECAP_REDIS_URL` | `PROCESSING_REDIS_URL`, then `redis://127.0.0.1:6386` |
| `RECAP_QUEUE_PREFIX` | `capdub-phase4d` |
| `RECAP_CONCURRENCY` | 1, range 1–8 |
| `RECAP_HEARTBEAT_MS` | 5,000 |
| `RECAP_LEASE_MS` | 60,000, at least three heartbeats |
| `RECAP_RECONCILE_MS` | 5,000 |
| `RECAP_RETRY_BASE_MS` | 5,000 |

Existing AI kill-switch, encrypted credential, destination, response-byte/request-time and budget settings apply. Route only a supported `openai_chat` or `mock` model with recap capability and complete configured USD pricing/context/output limits. The generic text endpoint cannot bypass the durable recap domain.

Recovery preserves uncertain sent work for investigation; there is no unsafe force-retry control. Roll back application code while retaining migration 0011, immutable source/script versions, attempts, accounting and original media. Phase 4D stops before voice synthesis, dubbing, alignment, Remotion, rendering, billing, payments or production deployment.
