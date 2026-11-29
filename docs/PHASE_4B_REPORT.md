# Phase 4B report — transcription engine

## Status and boundary

Phase 4B adds a provider-neutral transcription engine on `feat/phase-4b-transcription`: speech-to-text adapters on the Phase 4A gateway, a durable asynchronous job model, bounded audio slicing and chunk planning, deterministic cross-chunk merging, a transcript schema with versions/edits/exports, and Transcript Studio.

Verified: isolated migrations, mock-provider contracts, live-database transcription integration, real private source playback, six responsive viewports, edit persistence, queued execution by the non-root worker, and corrected awaited local benchmarks. No commercial provider call, accuracy claim, invoice, production-capacity measurement or live multi-hour transcription is claimed.

Rollback boundary: `rollback/phase-4a-before-4b`. Roll back by application version and keep additive transcription rows, artifacts, audit/usage references and private source media. Do not drop tables, purge buckets, or delete provider credentials as part of an application rollback.

## Branches and commits

| Item | Value |
|---|---|
| Implementation branch | `feat/phase-4b-transcription` |
| Rollback branch | `rollback/phase-4a-before-4b` |
| Phase 4A checkpoint | `2671f14` |
| Phase 3C rollback checkpoint | `ef7865a` |
| Phase 4B base commit | `b08a2dd16f11554f44d35f7dbc1eafa96a67d7e7`; completion repairs are a subsequent commit |

## Provider adapters

`server/ai/transcription-adapters.ts` implements three real speech-to-text protocols, kept separate from every text-generation protocol:

- `openai_transcriptions` — `POST /v1/audio/transcriptions`, multipart `file`/`model`/`language`/`response_format`, optional `timestamp_granularities[]` and `prompt`.
- `openai_compatible_transcriptions` — the same wire shape against a configurable `/v1` base URL.
- `elevenlabs_transcriptions` — `POST /v1/speech-to-text`, multipart `file`/`model_id`/`language_code`; no unrestricted cloud-storage URL is sent.

Documented, per-model configuration is persisted on `ai_models`: `pricing_unit`, `audio_cost_per_minute`, `pricing_currency`, `supported_languages`, `supported_audio_formats`, `max_audio_bytes`, `max_audio_seconds`, `timestamp_granularity`, `supports_language_detection`, `supports_diarization`, plus provider `request_timeout_ms`. Capability flags (`verboseJson`, `diarizedJson`, `wordTimestamps`, `diarization`, `prompt`) decide which request features may be used. Nothing is inferred: an unsupported capability is a refusal (`AI_CAPABILITY_UNSUPPORTED`), and no model limit is hard-coded as a global constant.

A `TranscriptionProvider` interface plus a protocol switch is the seam for a future local/self-hosted transcription provider; no Whisper weights, GPU runtime or local model is installed in this phase.

## Durable job architecture

PostgreSQL is the record; Redis only delivers. `transcription_outbox` holds a transactional dispatch intent written in the same transaction as each state change, and BullMQ delivers `{runId, generation}`.

- `transcription_runs` holds owner, project, source media, audio artifact, analysis manifest + checksum, provider/model, contract version, requested/detected language, state, progress, chunk counters, lease token/expiry, dispatch generation, idempotency key and a deterministic `execution_key`.
- `transcription_chunks` holds ordinal, owned `source_start_us`/`source_end_us`, `request_start_us`/`request_end_us`, checksum, state, attempt counters, lease fence and usage.
- `transcript_versions`, `transcript_segments`, `transcript_edits`, `transcription_events`, `transcription_ai_requests` and `transcription_budget_reservations` complete the model.

A chunk is claimed under a fenced lease token; every write is guarded by that token, so a duplicate, stale or replayed delivery can never write results, advance progress or bill twice. An expired lease is recovered by reconciliation, and the durable outbox republishes accepted work after an API/worker/Redis restart. Redis loss never loses accepted work.

## Audio preparation and chunking

The audio artifact from Phase 3C `audio_extract` is canonical 16 kHz mono s16le PCM in RIFF/WAVE. `server/transcription/audio.ts` parses that container and turns a chunk's request span into a byte range (32,000 bytes/s, frame-aligned), reading only a ≤4 KiB header probe plus the slice, then wrapping it in a fresh WAVE header.

Only the selected slice is transmitted. Whole-artifact byte ceilings no longer reject a long source whose individual chunks fit. The corrected benchmark reads a scaled 30-second fixture; 90-minute cases exercise planner metadata only. Source movies are never downloaded for transcription, and the validated run's non-zero stream start is preserved.

Container and range validation reads a bounded header before deciding whether PCM can be sent. Truncated declared data, unsupported containers and oversized slices fail before a provider request; no whole-file fallback is used.

Handled explicitly: video without audio and audio-only media (manifest validation), multiple audio streams (the verified selected stream index must match), unsupported formats and provider limits (preflight refusal), silence-only recordings (a successful empty transcript), corrupted or truncated audio (container/length checks), and missing/deleted artifacts (`TRANSCRIPT_AUDIO_MISSING`, checked before any request because the artifact ETag is re-verified under the run's ownership).

## Timestamp normalization and merge

Provider seconds convert once, in the worker: `sourceUs = sliceStartUs + round(providerSeconds × 1e6)`, where `sliceStartUs` is the frame-aligned start actually sent. Segments are bounded to `[sliceStartUs, sliceEndUs]`, so a provider cannot place text on audio it never received. Invalid, empty, out-of-order or non-integer intervals are rejected or dropped with the rejection surfaced — never interpolated.

The merge prefers the chunk whose owned span contains a segment midpoint, but removes an overlap copy only when that neighbour actually reported a matching interval and text. Unmatched dialogue survives with an uncertainty marker. Legitimate repeated dialogue is retained. Successful empty transcripts remain readable with warnings. Assembly and terminal state commit in the same fenced transaction.

Word-level timestamps are preserved only where the provider genuinely supplied them; segment-only providers never get invented words. Provenance is recorded per segment (`provider`), and user edits produce separate rows/revisions.

## Usage, cost and privacy

Budget admission and settlement share a PostgreSQL advisory lock, so global reservations include other owners' in-flight amounts; owner limits include their own reservations. Settlement uses observed configured-price cost, not an ignored actual-cost argument. Unknown outcomes retain the conservative reservation estimate. A repeated attempt reference returns the existing usage row rather than inserting an orphan duplicate.

A request that provably never reached the provider (invalid request, blocked destination, unsupported capability) releases its reservation. A timeout, 5xx or dropped connection keeps it spent, because a call that may already have been billed must not look free. Unknown outcomes are recorded as `outcome_unknown`, never as success.

Completion repairs also pin the admitted provider/model at execution, renew database leases, observe cancellation during provider I/O, apply provider limits to request spans rather than whole artifacts, queue the next chunk without a live lease, preserve real word timestamps, and honor the AI kill switch. Cancellation after sending may remain `outcome_unknown`; it is never advertised as a free cancelled request.

Admission replay now also compares source/language/provider/model execution identity after dispatch generations advance, so a second Start with a new idempotency key returns the existing run instead of initiating duplicate paid work.

Privacy: consent is provider-specific (`consent: true` plus `expectedProviderId`); if routing changed between estimate and start the request is refused (`TRANSCRIPT_PROVIDER_CHANGED`) rather than sending media somewhere new. Only the selected chunk bytes are transmitted. No object key, signed URL, credential or transcript content is logged, and no automatic provider fallback is authorized.

## API surface

All routes are authenticated, CSRF-protected on writes, owner-derived, rate limited and body-limited: create, estimate, list, get, progress, cancel, retry, resume, chunk retry, versions, segments (paginated, optional revision), segment PATCH (optimistic revision), restore version, and export. Administrators get no implicit bypass — ownership comes from the session user, not from role.

## Transcript Studio

`/projects/:id/transcript` renders source selection, audio stream and language choice, model selection, estimate, start, live progress with per-chunk state, cancel/retry, source playback, click-to-seek, active-segment highlight, search, editing with save status, timestamp editing, history and restore, plus loading/empty/error/partial states. Labels are caller-supplied, so switching the UI language never rewrites transcript text. English and Myanmar strings are complete (92 keys each, no untranslated values).

Browser review found and fixed two client defects that unit tests could not see: the client schema required `updatedAt` while the shared DTO and server emit `editedAt`, so every transcript load failed validation; and the save notice stored a resolved string, so it stayed in the old language after a switch. Both are fixed and re-verified in the browser.

## Automated verification

| Suite | Result |
|---|---|
| Combined affected API/storage/transcription/AI run | 16 files: 232 passed, 3 authentication harness failures (mail directory unset) |
| Authentication-only corrected rerun | 5/5 passed with `MAIL_TRANSPORT=file MAIL_DIR=var/test-mail` |
| Earlier worker-focused run | 178 passed; one storage CORS harness failure (origin unset), subsequently passed in combined run |
| Final post-admission-edit check | 35/35 integration + API contract tests; both typechecks passed |
| Live-database transcription integration | 22/22 passed, including seven new safety regressions |
| Slicing/merge unit file | 16/16 passed |
| Browser review | All six viewports, private video loading/seek, edit save/reload and EN/MM preservation passed |
| Playwright transcript regression | 6/6 passed (43.1 seconds), one at each required viewport |
| Non-root asynchronous consumer | Queued run completed via BullMQ; one chunk, exactly one usage attempt |
| TypeScript, production frontend build | Passed after final code changes |
| Localization / production audit | 906 keys, zero errors (19 literal warnings); zero production dependency vulnerabilities |

Failure coverage includes malformed responses, invalid timestamps, rate limits, timeouts, unsupported language/model, oversized responses, empty transcripts, partial chunk failures, duplicate execution, cancellation, and unknown outcomes — all against the deterministic mock provider with synthetic audio.

## Benchmarks

Corrected awaited micro-benchmark: five-second PCM slice 1.80 ms median; 1,000-segment merge 6.85 ms; 5,000-segment merge 31.64 ms; 600-chunk boundary-copy merge 6.48 ms. The previous 0.01 ms slice and mislabeled workload figures are withdrawn. See `TRANSCRIPTION_BENCHMARKS.md` for p95, exact counts and limits.

## Known limitations

- No commercial provider was called: latency, billed cost and real speech accuracy are unverified.
- Transcription quality, especially for Myanmar, is unmeasured and not promised.
- SRT/VTT represent transcript segments; they are not broadcast-optimized subtitle line wrapping.
- No translation, voice generation, burned-in captions, recap generation or billing — those are later phases.
- Speaker labels appear only when a provider genuinely returns them; no diarization is synthesized.
- The 300 s target / 1.5 s overlap / concurrency 1 defaults are provisional development settings.
- Retrying failed chunks reuses the artifact version pinned at admission; a replaced source artifact requires a new run.
- These are targeted/combined affected suites, not a claim that every repository test or commercial-provider scenario passed. Non-root processing's historical full suite was not rerun in this completion repair.
- The review fixture seeds a Phase 3C-shaped manifest for controlled media; it does not claim a fresh full pipeline analysis. Actual transcription, private object retrieval, revision editing and playback use the real service paths.

## Rollback and preview

Playable preview: `http://127.0.0.1:5201/projects/1cb83676-db98-42c4-b082-752d8543c283/transcript`, API `127.0.0.1:3009`, mock `127.0.0.1:9010`, database `capdub_phase4b_review_test`, private bucket `capdub-phase4b-review-test`, transcription prefix `capdub-phase4b-review-test`, media prefix `capdub-phase4b-review-media-test`. Account: `phase4b-review@example.test` with the existing local QA password; no password is committed. Source URLs expire and must be regenerated by reopening the project. Tunnel frontend 5201 and private storage 9000 for remote review. Existing 5180/5200 remain untouched; no listener was present on 5198/5199 when resuming.

The non-root release is `/opt/capdub-phase4b`; workspace `/var/lib/capdub-phase4b/work`; health `/var/lib/capdub-phase4b/worker-status.json`. Committed completion repair: `f4ddd17dce51b66ccbe52943f84169c7220eb314`. Final supervised process names: `phase4b-review-worker-final`, `phase4b-playable-api-final`, `phase4b-playable-web`. Stop only those names for rollback; restore code from `rollback/phase-4a-before-4b` using a separate checkout, keeping migrations, rows, private objects and provider credentials.

## Out of scope, not started

Phase 4C visual scene analysis, recap generation, Phase 4E translation, AI voice generation, dubbing, Remotion, final rendering, customer billing and production deployment.
