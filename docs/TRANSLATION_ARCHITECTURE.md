# Translation architecture — Phase 4C

## Input and synchronization contract

A translation run consumes one completed Phase 4B transcription run and one specific published transcript revision. Admission derives ownership through the live project, project-media link and source asset; it snapshots the selected revision's segment identities, order, source text and integer microsecond intervals. Later transcript edits never change that snapshot.

`shared/translation.ts` owns language, state, request, revision and segment contracts. Language codes are canonical lowercase BCP-47-ish tags; English (`en`) and Myanmar (`my`) are the first UI pair, with other language codes accepted by the engine and UI. Source language can be explicitly unknown (`und`). UI locale is independent of source/target language and generated text.

The provider receives stable segment IDs and text. It never receives authority over timestamps, source media, segment ordering or segment count. The adapter rejects missing, extra, duplicate or unknown identities; an unambiguous permutation is normalized by identity. Domain merge requires the exact expected sequence, rejects blank output and retains repeated dialogue. Translation segments bind to the immutable source snapshot in SQL. All translation revisions have identical source IDs, ordinals, `start_us` and `end_us`; manual changes are text-only.

## Module boundaries

- `server/ai/translation-adapters.ts`: dedicated chat-completions JSON contract and deterministic mock protocol, destination checks, bounded streaming responses, sanitized provider errors.
- `server/ai/gateway.ts`: primary-route admission, immutable provider/model/endpoint/limits/pricing/version snapshot, current enablement/kill-switch checks and exactly one adapter invocation. No hidden retry, fallback or second accounting write.
- `server/translation/{schema,service}.ts`: authorization, admission, idempotency, immutable revision publication and optimistic edits.
- `server/translation/{batching,merge}.ts`: pure bounded segment partitions and conservative identity/text merge.
- `server/translation/{queue,worker}.ts`: PostgreSQL dispatch intent, BullMQ delivery, fenced leases, heartbeat, recovery and safe retry.
- `server/translation/accounting.ts`: reservation before dispatch and atomic attempt usage/settlement.
- `server/translation/export.ts`: selected-revision wrapper around the Phase 4B SRT/VTT renderer.
- `src/components/TranslationPanel.tsx`: Transcript Studio panel; the deferred `translation` locale namespace follows Phase 2C.

## Provider gateway

The closed vocabulary already catalogued `translation`; Phase 4C marks it executable only through `openai_chat` and `mock`. The text-generation endpoint refuses translation, directing execution through the durable domain. The wire adapter uses `POST /v1/chat/completions`, bearer authentication, a system instruction, a separate user JSON data message, and a strict JSON response schema containing only IDs/text. Source dialogue is untrusted data, never interpolated into system instructions.

SSRF policy, exact internal host/port development allowlist, no redirects, request timeouts and response-byte ceilings apply. Credentials are decrypted at execution and never stored in run DTOs, source snapshots, logs or subtitle exports. Provider/model/protocol, contract, adapter and prompt versions remain on the run for audit. Operator renames cannot rewrite admitted audit names. Endpoint/model/protocol changes refuse execution instead of sending text to another destination.

The mock protocol emits explicitly marked synthetic EN/MY/generic-language text and performs no network I/O. It establishes execution correctness, not translation accuracy. Wire tests inject synthetic HTTP responses; no commercial provider is used.

## Durable execution and idempotency

Migration `0010_phase4c_translation.sql` adds runs, source snapshots, batches, batch attempts, idempotency-key aliases, reservations, versions, segments, outbox and events. Earlier migrations are unchanged.

Admission serializes by owner. Each job key records the complete request hash; reuse with different input returns `IDEMPOTENCY_CONFLICT`. A new job key describing the same execution snapshot aliases the existing run. Execution identity includes the source revision/checksum, language pair, resolved provider/model/configuration and algorithm versions. Redis receives only `{runId,generation}`; PostgreSQL is authoritative.

One delivery claims one batch under a lease token. Batches contain at most 32 segments and 32,768 UTF-8 JSON bytes, and must fit the configured model context/output allowance. An oversized individual segment is refused before a provider call rather than split or silently truncated. Per-batch checksums avoid rescanning the complete source for each provider request.

The worker commits a reservation and prepared attempt before a durable sent marker, then makes one gateway call. Results, unique usage link, settlement, batch completion and the next dispatch intent commit under the same fence. Final assembly publishes sealed revision 1 and the terminal completed state atomically. Replayed/stale deliveries cannot publish, reserve, charge or call the provider again.

A definitive rate-limit rejection can retry with bounded exponential delay (three attempts). Preflight refusals expose stable internal errors and may be retried after operator correction. A sent timeout, malformed success, dropped connection, server failure or expired sent lease becomes `outcome_unknown`; it is never automatically or manually resent by the retry API. This is a conservative at-most-once policy for uncertain provider work, not a claim of distributed exactly-once commercial billing. A crash before the actual send but after the sent marker can require operator investigation.

## Accounting

Internal accounting uses configured USD token prices and integer micro-USD arithmetic from the Phase 4A gateway. Translation admission requires complete token pricing, context window and output-token limits. The conservative reservation uses serialized UTF-8 prompt bytes plus instruction/schema overhead as an input-token bound and the configured output cap. It is an estimate, never an invoice.

Translation and transcription share the existing accounting advisory lock and include both domains' in-flight reservations in budget guards. Successful provider-reported tokens reconcile to configured-price usage; missing usage retains the estimate. Uncertain sent outcomes retain the full reservation. Proven unsent requests and definitive rate-limit rejections release it. Each durable attempt can link to one usage row, preventing duplicate internal charges.

No billing, payments, credits, customer pricing or commercial invoice reconciliation is implemented.

## Immutable human revisions and exports

Machine output is sealed revision 1. A text PATCH includes `expectedVersion`; the service locks the run and only edits its active revision. Accepted edits copy the complete revision forward, preserve untouched neighbours and source timing, attach actor/provenance/checksum and publish a new active revision. Stale edits return `TRANSLATION_SEGMENT_CONFLICT`. SQL guards reject updates/direct deletions of sealed revisions, source snapshots and segment rows; parent deletion cascades remain compatible with existing lifecycle/test cleanup. No new automatic retention or deletion policy is enabled.

Every revision remains selectable for reads and export. SRT/VTT reuse the existing deterministic UTF-8 renderer. Stored timing is exact in microseconds; subtitle files use the renderer's existing millisecond precision and escaping/control-character rules. Exports are generated on demand and create no duplicate storage asset.

## HTTP and UI

All routes require authentication, owner access and rate limits; writes also require CSRF. Roles do not bypass ownership.

| Method | Path | Result |
|---|---|---|
| GET | `/api/v1/projects/:projectId/translations/provider-preview` | Provider/model preview; no transmission/reservation |
| POST | `/api/v1/projects/:projectId/translations` | Consented, idempotent admission (`Idempotency-Key`) |
| GET | `/api/v1/projects/:projectId/translations` | Paginated authorized runs |
| GET | `/api/v1/translations/:id` or `/progress` | Durable run state/audit metadata |
| POST | `/api/v1/translations/:id/cancel` or `/retry` | Safe cancellation/re-admission |
| GET | `/api/v1/translations/:id/versions` | Immutable revision history |
| GET | `/api/v1/translations/:id/segments` | Paginated selected revision with source text/timing |
| PATCH | `/api/v1/translations/:id/segments/:segmentId` | New immutable text revision |
| GET | `/api/v1/translations/:id/export?format=srt\|vtt&version=N` | Deterministic selected-revision subtitles |

Transcript Studio offers source revision viewing without restoration, target selection, provider disclosure/consent, run state, source/translation side by side, text drafts, optimistic save, translation history and downloads. Drafts survive polling, locale switches and selection changes while the panel is mounted. Browser reload restores saved revisions, not unsaved drafts. EN/MY stable error messages never expose raw provider bodies.

## Worker configuration and operation

Run `npm run worker:translation` as a separately supervised process attached to the same database and isolated Redis namespace as the API. This task does not install or alter any system service.

| Variable | Default |
|---|---|
| `TRANSLATION_REDIS_URL` | `PROCESSING_REDIS_URL`, then `redis://127.0.0.1:6386` |
| `TRANSLATION_QUEUE_PREFIX` | `capdub-phase4c` |
| `TRANSLATION_CONCURRENCY` | 1 (range 1–8) |
| `TRANSLATION_HEARTBEAT_MS` | 5000 |
| `TRANSLATION_LEASE_MS` | 60000; at least three heartbeats |
| `TRANSLATION_RECONCILE_MS` | 5000 |
| `TRANSLATION_RETRY_BASE_MS` | 5000 |

Existing `AI_KILL_SWITCH`, credential, destination and budget settings apply. Rollback is by application version; retain migration 0010, revisions, attempts, accounting and source media. Stop after Phase 4C: no recap, voice, dubbing, render pipeline, billing or deployment.

Executed checks and their limitations are recorded in `PHASE_4C_REPORT.md`.
