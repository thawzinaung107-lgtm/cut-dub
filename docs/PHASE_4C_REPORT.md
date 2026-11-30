# Phase 4C report — Translation engine

## Status and boundary

Phase 4C implements translation on `feat/phase-4c-translation`, following the Phase 4A gateway and Phase 4B transcription contracts. Changes are left uncommitted for external review. No commit, push, deployment, systemd action, commercial AI call, recap generation, voice synthesis/dubbing, rendering or billing was performed.

The implementation translates a completed transcript's specific immutable revision. It preserves every source segment identity, count, order and exact integer-microsecond start/end timing. Machine output is revision 1; human text edits create new sealed immutable revisions before any render integration exists.

Rollback is by application version. Retain additive migration 0010, source media, source snapshots, revisions, attempts, events and accounting. No destructive rollback or retention automation is introduced.

## Delivered files

| Area | Added / changed |
|---|---|
| Domain | Added `shared/translation.ts`; `server/translation/{schema,service,queue,worker,index,batching,merge,export,accounting,routes}.ts` |
| Gateway | Added `server/ai/translation-adapters.ts`; changed `shared/ai.ts`, `server/ai/{gateway,config,service}.ts` |
| App integration | Changed `server/app.ts`, `server/transcription/accounting.ts`, `package.json`, `.gitignore` |
| Studio | Added `src/components/TranslationPanel.{tsx,css}`, `src/lib/translation.ts`, `src/lib/translationLocale.ts`, `src/locales/{en,my}/translation.json`; changed `src/components/TranscriptWorkspace.tsx` |
| Database | Added `migrations/0010_phase4c_translation.sql`; appended migration journal entry; earlier SQL migrations unchanged |
| Tests | Added `tests/ai/translation-adapters.test.ts`, `tests/translation/{fixtures.ts,core.test.ts,integration.test.ts}`, `tests/api/translation.test.ts`, `tests/e2e/translation.spec.ts`; updated the existing gateway translation-refusal contract in `tests/ai/gateway.test.ts` |
| Documentation | Added this report and `TRANSLATION_ARCHITECTURE.md`; updated `IMPLEMENTATION_PLAN.md` |

The `worker:translation` npm command starts the standalone durable consumer. No service installation or integration with an existing systemd unit was performed.

## Provider and audit contract

The existing closed capability catalogue already contained `translation`; it now marks translation executable only for `openai_chat` and `mock`. The generic generation API refuses translation so it cannot bypass durable admission, consent or accounting.

The real wire adapter uses chat-completions structured JSON with stable segment IDs/text. It validates complete unique identity coverage, normalizes only an unambiguous permutation, refuses blank/malformed output and never accepts provider timing. Destination policy, redirect refusal, bounded streaming response reads, timeout/cancellation and sanitized stable errors apply. Root provider URLs resolve to `/v1/chat/completions`; explicit API base paths retain their configured prefix.

Execution pins provider ID/name, model record/model name, protocol, endpoint, token/context limits, configured prices, contract version, adapter version and prompt version. Current kill-switch/enablement checks remain enforced; route changes never silently send text to an alternate provider. Credentials are decrypted at execution and excluded from public DTOs, subtitles and audit snapshots.

Verification uses deterministic synthetic mock output only. Injected HTTP fixtures exercise the chat adapter's wire and failure paths without contacting a commercial endpoint.

## Durable execution, retry and accounting

PostgreSQL stores runs, source snapshots, bounded batches, attempts, alias job keys, reservations, revisions, output segments, outbox and events. BullMQ delivers only run ID/generation. One delivery claims one batch under a renewable fenced lease, verifies its pinned checksum, reserves before the durable sent marker and executes exactly one gateway call.

Batches contain at most 32 segments / 32,768 UTF-8 JSON bytes and obey configured model context/output limits. An oversized individual segment fails admission before transmission. Final publication and run completion share a fenced transaction.

Same-key replays and equivalent execution aliases reuse the existing run. Different input under a used key returns `IDEMPOTENCY_CONFLICT`. Repeated/stale deliveries make no extra provider call, usage charge or output revision. Subtitle downloads are generated on demand and do not create storage assets.

Translation and transcription use the existing shared accounting advisory lock and count both domains' in-flight reservations. Each attempt has one usage link. Provider-reported tokens reconcile to configured-price cost; unavailable tokens retain the conservative reservation. This is internal estimated accounting, not customer billing.

Definitive rate-limit rejection retries with bounded exponential delay, at most three attempts, keeping completed neighbours. A timeout, malformed sent response, server failure, connection interruption or crashed sent lease becomes `outcome_unknown`, settles conservatively and refuses retry. Unknown provider work is never advertised as free or safe to resend. Preflight refusals release reservations without fabricated provider usage.

## Revisions, synchronization and access

Source and target metadata support generic lowercase BCP-47-ish codes, with `en`/`my` first-class in UI and tests and explicit `und` source-language support. A run snapshots the selected source revision, so later transcript edits cannot change the translation's source text or timing.

SQL guards bind every output row to its source snapshot and reject mutations/direct deletions of sealed output. Text-only PATCH requires the active `expectedVersion`, appends a complete new revision and preserves the provider original. Parent lifecycle cascades remain possible; no automatic deletion policy is added. All HTTP reads/writes, exports and worker claims recheck live owner/project/source association; Super Admin receives no cross-owner bypass. Mutations require CSRF.

SRT/VTT reuse the Phase 4B renderer. Stored microseconds remain exact; files use the renderer's existing millisecond precision, escaping and control-character rules.

## Executed automated verification

All commands used isolated loopback test resources; no existing preview or service was restarted. Application tests used `capdub_phase4c_test`; browser tests used `capdub_phase4c_e2e_test`; processing regressions used a separate `capdub_phase4c_processing_test`. Private storage bucket: `capdub-phase4c-test`. Queue prefixes were dedicated `*-test` namespaces.

| Check | Observed result |
|---|---|
| Fresh migration + seed on isolated application and browser databases | Passed; all 11 migrations applied |
| Migration replay on application database | Passed; no duplicate application |
| Application/API/storage/AI/transcription/translation run | 20 files, 292 passed / 1 adapter URL case failed while its correction was being integrated |
| Corrected adapter-only rerun | 36/36 passed |
| Final affected translation run | 4 files, 58/58 passed after all adapter/export changes |
| Existing non-root processing regressions | 8 files, 51/51 passed; real FFmpeg/FFprobe, storage, BullMQ, pipeline and recovery |
| Server TypeScript | Passed |
| Frontend TypeScript and production build | Passed; output isolated in `var/phase4c-build` |
| EN/MY localization checker | 10 namespaces, 1,000 English keys matched; 0 errors, 19 existing English-literal warnings |
| Translation browser workflow | 6/6 passed at all required viewports |
| Extended browser errors/screenshots | 2/2 passed at desktop and 360px; disabled-provider errors translated EN/MY |

The initial combined non-root attempt exceeded its command deadline; a later non-root application run was interrupted after appearing stalled in storage. Application suites were then run under the normal root test identity, with actual processing suites separately under non-root. These interrupted attempts are not passing-suite evidence. No test was skipped or weakened to accommodate root execution; the processing suites retained their real non-root sandbox checks.

The new translation files contain 58 Vitest cases: adapter 36, core 8, integration 12, HTTP 2. Integration proves multi-batch timing/count equality, concurrent key replay, semantic alias conflict, unique accounting/revision output, stale-edit fences, original-revision recovery/export, MY→EN, source revision pinning after edits, rejection retry with neighbour reuse, ambiguous timeout refusal, sent-lease recovery, cross-domain budget guard, kill switch, source unlinking/ownership, queued cancellation and actual lost-Redis-delivery reconciliation. Adapter tests cover schema identity errors, extra/missing/duplicate output, malformed/truncated/refused/oversized responses, bounded streaming reads, credentials, rate limit/server failures, timeout/cancellation and destination refusal.

Across completed runs, every one of the 344 Vitest cases passed: 293 application/domain cases and 51 processing cases. This is combined evidence from the broad run plus corrected affected reruns, not a claim of one uninterrupted green full-suite command. Browser verification adds eight passing scenario executions (six viewport workflows plus two extended failure-message checks).

## Browser evidence

The production build ran against a separate review API/frontend, and Playwright exercised the real API and BullMQ mock consumer. Browser tests seed a synthetic completed Phase 4B transcript: they do not claim a fresh source upload or transcription run. Translation admission, queued execution, editing, revisions and download use the real application paths.

Observed at 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740:

- Selected source revision, English/Myanmar languages, provider preview and explicit consent start a real durable mock translation.
- Source text and translation display with unchanged `00:00:00.000123 → 00:00:01.500456` timing.
- A Myanmar draft survives UI locale switching; Save publishes revision 2 and a localized saved notice.
- Revision 1 retains the provider original read-only; revision 2 contains the manual edit and survives reload.
- Downloaded revision-2 SRT contains the actual saved Myanmar edit.
- The Myanmar page has no document horizontal overflow.

A further desktop/360px check disables the configured mock provider and verifies the visible stable `AI_PROVIDER_DISABLED` message in both languages. A managed Chromium tab also exercised start/completion/manual save and visually inspected desktop side-by-side text and the stacked 360px Myanmar editor. Screenshot crops in a nested scrolling workspace can contain blank clipped regions; the observed viewport and assertions, rather than a full-page screenshot alone, establish usability.

Playwright artifacts are under ignored `test-results/`; desktop/mobile panel screenshots from the extended run are in process directories `3073327` and `3075052`. No screenshots contain commercial provider output.

## Known limitations

- No commercial provider call, invoice, translation accuracy, Myanmar linguistic-quality, latency or production-capacity claim. Native-speaker review remains pending.
- Exactly-once commercial billing cannot be proven across a network crash. The engine prevents blind replay by retaining uncertain work as `outcome_unknown`; operator investigation is required and there is no unsafe force-retry control.
- Translation requires configured USD token pricing, context and output-token limits. Conservative byte/token estimates can reserve more than final provider usage; missing usage remains estimated.
- Batches are capped at 32 segments / 32KB; a single segment exceeding the configured bound is rejected rather than split. Empty/silence-only transcripts have no text to translate and are refused as unready.
- Every batch has bounded provider I/O, but admission and final immutable revision publication materialize the complete selected transcript. Large-revision storage/performance is not production-certified; the engine caps inputs at 100,000 segments.
- Unsaved translation drafts persist while the panel remains mounted, including locale/page/revision changes; they do not survive reload or leaving the workspace. Saved immutable revisions do survive.
- Exact microsecond timings are stored and displayed, while SRT/VTT retain existing millisecond formatting. No subtitle reflow, reading-speed optimization or burned-in captions.
- Only Chromium browser behavior is verified here; no Safari/WebKit or native-speaker typography certification.
- Production build emits existing Rollup/Zod annotation warnings and a >500KB main-chunk warning. These do not fail the build.
- No retention automation, provider-fallback consent flow, recap, voice/dubbing, render integration, billing/payment or production deployment.

## Stop boundary

Phase 4C only. Working code, migration, tests and documentation remain uncommitted on the requested branch. Existing services, public preview and excluded release directories were not altered. Future phases require separate approval.
