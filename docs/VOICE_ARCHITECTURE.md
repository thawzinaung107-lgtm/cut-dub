# Phase 4E — Voice synthesis and dubbing

## Boundaries

- `shared/voice.ts`: contract/adapter version 1, voice configuration, run, artifact, immutable timeline/version DTOs and closed error vocabulary.
- `server/ai/voice-adapters.ts`: one synthesis invocation, bounded authenticated audio download, deterministic playable mock tone. `gateway.ts` admits only the enabled `voice` primary and revalidates pinned provider identity/kill switches before execution. Generic text generation cannot execute TTS.
- `server/ai/{service,routes}.ts`: Super Admin voice configuration CRUD and configured character pricing; existing audit trail. `AiProviderAdmin.tsx` exposes voices, configuration and usage. No real voices are seeded.
- `server/voice/{service,schema,routes}.ts`: owner authorization, completed recap version pinning, admission/idempotency aliases, regeneration, preview caching and private playback/export access.
- `server/voice/{worker,queue,index}.ts`: PostgreSQL durable intent, fenced leases, heartbeat, BullMQ dispatch, startup/periodic recovery and conservative retries. Start with `npm run worker:voice`; no service installation is required.
- `server/voice/accounting.ts`: reserve/reconcile configured USD character costs in the existing usage/accounting domain.
- `server/voice/audio.ts`: bounded local FFprobe/FFmpeg, object storage, raw retention, loudness normalization and combined WAV assembly.
- `server/voice/timeline.ts`: deterministic measured placement and the established transcript SRT/VTT exporter.
- `src/components/DubbingPanel.tsx`, `src/lib/{voice,voiceLocale}.ts`, `src/locales/{en,my}/voice.json`: Transcript Studio controls, polling, native playback, consent and immutable version selection.

Migration `0012_phase4e_voice.sql` is additive: new voice/configuration tables, character-price/usage columns, widened existing closed vocabulary checks. Earlier migrations remain unchanged. Retain all schema, attempts, versions, accounting and media on application rollback.

## Admission and provenance

A dubbing run pins exactly one completed recap's sealed version: recap run ID, script version ID and integer version, project and owner. Admission copies line identities, ordering, text and nullable advisory timings into durable per-line batches. Reads and worker execution recheck the live owner/project/media association through the recap source checks. Super Admin is not an ownership bypass. Maximum 1,000 narration lines, each at most 8,000 Unicode code points; no truncation.

The full configured voice snapshot includes its configuration ID, provider/model record IDs, provider voice ID, display name, language metadata, model ID, language code, settings and enabled value. Provider/model/protocol/destination, configured USD character price, timeout, contract and adapter version are separately pinned. Later configuration edits do not rewrite runs; disabling the provider/model or the global kill switch prevents new calls. Credentials are decrypted only during execution and are absent from DTOs and stored snapshots. A changed pinned provider identity refuses execution rather than rerouting.

The real `vibi_tts` adapter sends `POST /v1/text-to-speech/{configured voice ID}` with `text`, `language_code`, `provider: elevenlabs`, `model_id` and optional `voice_settings`. It downloads the JSON `audio_url` with the same `xi-api-key`. Both steps disable redirects and enforce destination policy. Audio must be same-origin HTTPS under `/audio/`; credentials never follow arbitrary provider-supplied URLs. JSON is capped at 64 KiB (or the smaller gateway ceiling), downloaded audio at 32 MiB, and both share one deadline. Voice/model/language combinations are data, never adapter constants.

`mock_tts` generates mono PCM WAV tones, not speech, with duration determined by Unicode code point count. Real FFprobe measurements still govern placement. Synthetic provenance is recorded on artifacts and exposed in run/placement DTOs and the UI.

## Durability and recovery

PostgreSQL owns runs, line batches, attempts, outbox, events, budget reservations, artifacts and immutable versions. Redis carries only run ID and dispatch generation. A delivery claims one pending line or the final assembly stage under a renewable lease token. Attempts reserve cost before a durable sent marker; only then does the gateway execute. Result publication, accounting and state changes are fenced by the current unexpired lease. Duplicate/stale deliveries cannot call again or publish twice. The reconciler repairs lost Redis delivery and recovers expired leases at startup and periodically.

One active voice run per owner is admitted, including previews. `(owner, Idempotency-Key)` replay returns the same run; changed normalized input conflicts. Equivalent semantic admissions under a different key alias existing execution. Regeneration keys also alias `(run, line, expected version)` so a repeated action does not produce another charge or audio version.

Definitive rate-limit rejection can retry at most three attempts with bounded exponential delay. Proven pre-send failures release reservations and support explicit retry after correction. Sent network errors, timeouts, invalid success responses or expired sent leases remain `outcome_unknown`, settle conservatively and cannot be blindly retried. Cancellation before send makes no call; sent uncertain cancellation remains unknown rather than pretending it was free.

Raw audio is uploaded before probing/normalization and persisted with checksum, size, MIME, real duration and synthetic provenance before normalization. The completed provider attempt is reconciled at that boundary. Failed normalization retains raw audio and retries from it, without synthesis. Completed neighboring lines are always reused. Final assembly has no provider call and can retry independently. A confirmed successful provider call whose bytes could not be retained is recorded as completed usage with a nonretryable local failure, never silently resent. A crash between provider success and durable raw publication can still be ambiguous; exactly-once commercial charging is not claimed.

## Audio and storage

Artifacts use the existing private Phase 2D S3-compatible storage, under `final/{owner}/voice/{run}/…`. Each raw/normalized/combined object has a UUID, ETag, SHA-256, size, MIME and measured duration. Upload transport uses the storage adapter's MD5 integrity contract; downloads verify ETag, exact byte count and SHA-256. Retained artifact sizes charge the existing owner media account and quota. Physical objects uploaded immediately before a process/database failure may require operator orphan reconciliation; no automatic retention/purge is introduced.

FFprobe output is validated by Phase 3 `normalizeProbe`: exactly one audio stream, no video, positive bounded duration. Normalized audio must be mono 48 kHz PCM s16le WAV. FFmpeg `loudnorm` defaults to integrated **−16 LUFS**, true peak **−1 dB**, LRA 11. Raw files are retained separately. A failed probe or normalization yields a stable recorded error; it is never skipped. No line is sped up, trimmed or padded to fit a script window.

Local tools run without a shell, with file/pipe-only protocol and container whitelists, bounded probe/log output, two threads, `prlimit` address-space/CPU/file-size/open-file ceilings, abort/timeout process-group termination and private repository-local temporary directories. They are not a replacement for a production OS/container isolation boundary. Workspaces are cleaned on normal success/failure; abrupt process termination may leave an operator-cleanable directory.

## Placement, assembly and versions

All stored times are safe integer microseconds. Script order is authoritative:

1. First start = advisory start, or zero.
2. Subsequent start = `max(previous end + configured gap, advisory start or zero)`.
3. End = start + **probed normalized audio duration**.
4. Overflow = `max(0, end − advisory end)` when an advisory end exists, otherwise zero.

Default gap: 200,000 µs. Advisory times do not constrain duration. Placement data includes line/text identity, raw and normalized artifact IDs, measured duration, start/end, overflow and synthetic flag.

Assembly inserts explicit silence between placements, concatenates unchanged PCM samples with FFmpeg and probes the resulting single WAV. At 48 kHz the silence boundary rounds to the nearest sample; combined duration is checked against placement end within one sample plus accumulated integer-microsecond rounding. Captions are generated from placements/text, not source/advisory windows. SRT/VTT use established millisecond precision and Unicode sanitation/escaping. Total timeline duration is the last placement end; the combined artifact separately retains its own probed duration.

Each completed version stores its complete placements, combined artifact and SRT/VTT bodies atomically. Regeneration uses the same pinned voice/script, synthesizes only the selected line, copies unchanged line artifacts into the next version and recomputes all placements, combined track and captions. Previous versions remain immutable and readable while regeneration runs, fails or is cancelled. Optimistic `expectedVersion` prevents stale different-line regeneration. SQL pins run/line identity and prevents completed line, version and artifact mutation.

## Preview

A preview is a durable one-line run using fixed `VOICE_PREVIEW_TEXT`. It shares execution, storage, normalization and accounting behavior. Cache identity includes owner, complete configured voice/provider snapshots and sample text; repeats reuse in-flight or completed audio without another call. Configuration changes create a new cache identity. Owner-specific caching preserves privacy and accounting attribution. The user explicitly consents before the small real provider call; tests use only tones.

## API

Authentication and rate limits apply everywhere; writes require CSRF. UUID `Idempotency-Key` is required for creation and regeneration. Error envelopes carry stable codes localized in English/Myanmar.

| Method | Path | Result |
|---|---|---|
| GET | `/api/v1/voices` | Enabled voices on the enabled voice primary |
| POST | `/api/v1/voices/:id/preview` | Consented durable cached preview run |
| POST | `/api/v1/projects/:projectId/voice-runs` | Consented pinned admission |
| GET | `/api/v1/projects/:projectId/voice-runs` | Paginated runs; optional `recapRunId` |
| GET | `/api/v1/voice-runs/:id` or `/progress` | State, progress, provenance and stable failure |
| POST | `/api/v1/voice-runs/:id/cancel` or `/retry` | Cancel or safe failed-work retry |
| GET | `/api/v1/voice-runs/:id/versions` | Immutable version history |
| GET | `/api/v1/voice-runs/:id/lines?version=N` | Measured line placements and audio identities |
| POST | `/api/v1/voice-runs/:id/lines/:lineId/regenerate` | `{expectedVersion}`; next durable version |
| GET | `/api/v1/voice-runs/:id/timeline?version=N` | Selected complete timeline/version |
| GET | `/api/v1/voice-runs/:id/audio?version=N` | Expiring owner-authorized combined WAV access |
| GET | `/api/v1/voice-runs/:id/audio?version=N&artifactId=…` | Only selected-version raw/normalized playback access |
| GET | `/api/v1/voice-runs/:id/export?version=N&format=srt\|vtt` | Placement-synced caption attachment |
| GET/POST | `/api/v1/admin/ai/voices` | Super Admin list/create |
| PATCH/DELETE | `/api/v1/admin/ai/voices/:id` | Super Admin update/delete, audited |

## Configuration

| Variable | Default / policy |
|---|---|
| `VOICE_REDIS_URL` | `PROCESSING_REDIS_URL`, then loopback Redis at port 6386 |
| `VOICE_QUEUE_PREFIX` | `capdub-phase4e` |
| `VOICE_CONCURRENCY` | 1, range 1–8 |
| `VOICE_HEARTBEAT_MS` | 5,000 |
| `VOICE_LEASE_MS` | 60,000; at least three heartbeats |
| `VOICE_RECONCILE_MS` | 5,000 |
| `VOICE_RETRY_BASE_MS` | 5,000; maximum three provider attempts |
| `VOICE_GAP_US` | 200,000; pinned on admission |
| `VOICE_TARGET_LUFS` | −16; pinned on admission |
| `VOICE_TRUE_PEAK_DB` | −1; pinned on admission |
| `VOICE_WORKSPACE_ROOT` | Repository `var/voice-work`; private directory inside repository `var` |

Existing `AI_*`, credential/destination, daily budget and `STORAGE_*` configuration applies. Model pricing must be configured in USD per 1,000 characters. Counts use provider reports when present, otherwise exact Unicode code point count of sent text. Cost arithmetic uses integer micro-USD, rounding upward; unknown outcomes retain reservation cost. All four durable AI domains count one another's outstanding reservations under the existing shared advisory lock. No user balances, real-money billing or payments exist.

Audio bounds: 64 MiB raw local input (real adapter tighter at 32 MiB); 600 seconds per line; 7,200 seconds combined; 768 MiB maximum generated file; 2 GiB local per-operation temporary budget; 120-second local-tool deadline. These are guards, not certified production capacity.

## Stop boundary

No Remotion, video composition/rendering, billing, payments or production deployment. No real-provider quality, invoice accuracy, native-speaker linguistic certification or production-scale claim follows from synthetic verification.
