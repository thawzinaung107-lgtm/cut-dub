# Phase 4D report — Recap script generation

## Scope and boundary

Phase 4D adds durable movie-recap narration from one explicitly selected completed transcript or translation revision. Generated lines retain source references/grounding and advisory source-span timings. Version 1 retains provider provenance and immutable provider/model/contract/adapter/prompt metadata through its pinned run; text, insert, delete and reorder edits publish complete immutable human revisions with actor and optimistic version fencing.

Changes remain uncommitted on the current branch. No commit, push, branch creation/switch, systemd change, existing service restart, commercial provider request, voice/audio generation, alignment, Remotion, rendering, billing, payments or deployment was performed. All repository writes and build/test artifacts stayed inside `/root/projects/cap-dub`. The protected ports 8090/8091/5180 and `/opt/barlarlar` were not used.

## Changed files

| Area | Files |
|---|---|
| Domain | Added `shared/recap.ts` and `server/recap/{schema,service,batching,accounting,queue,worker,index,routes,export}.ts` |
| Gateway | Added `server/ai/recap-adapters.ts`; changed `shared/ai.ts`, `server/ai/{gateway,config,service}.ts` |
| Application/accounting | Changed `server/app.ts`, `server/{translation,transcription}/accounting.ts`, `package.json`, `.gitignore` |
| Database | Added `migrations/0011_phase4d_recap.sql`; appended `migrations/meta/_journal.json` |
| Studio | Added `src/components/RecapPanel.{tsx,css}`, `src/lib/{recap,recapLocale}.ts`, `src/locales/{en,my}/recap.json`; changed `src/components/TranscriptWorkspace.tsx` |
| Administration | Changed `src/components/admin/AiProviderAdmin.tsx`, `src/locales/{en,my}/ai.json` for the new purpose/capability |
| Tests | Added `tests/ai/recap-adapters.test.ts`, `tests/recap/{fixtures,core.test,integration.test}.ts`, `tests/api/recap.test.ts`, `tests/e2e/recap.spec.ts` |
| Documentation | Added this report and `RECAP_ARCHITECTURE.md`; updated `IMPLEMENTATION_PLAN.md` |

The local ignored `.env.phase4d-test` contains only isolated test configuration and a synthetic credential-encryption key; it contains no real provider API key. The new `worker:recap` command starts the standalone consumer without service installation.

## Behavior and invariants

- Source language is derived from the selected stored revision. Both transcript and translation source segment IDs/text/timings are copied into a pinned snapshot; later edits do not rewrite existing recaps.
- Styles: neutral/engaging/dramatic; lengths: short/standard/detailed. Length bounds apply per bounded batch: at most 4/8/16 lines and 2,000/4,000/8,000 narration characters respectively.
- Source partitions preserve source order, at most 32 segments and 32,768 UTF-8 bytes, with adapter serialization/context guards. Oversized individual segments are refused before provider dispatch.
- Capability and purpose `recap` execute through dedicated chat/mock adapters. The generic generation endpoint refuses recap execution. Prior catalogue meanings are retained.
- PostgreSQL is authoritative; BullMQ carries run ID/generation. Leases, sent markers, durable outbox/reconciliation and attempt usage links prevent replay from creating another provider call, script or charge.
- Sent unknown outcomes stay `outcome_unknown`, reconcile conservatively and cannot be retried blindly. Only pre-send work or definitively rejected attempts may retry.
- All three AI durable domains count one another's in-flight reservations under the existing advisory lock. Costs are configured-price integer micro-USD estimates, not invoices or customer balances.
- SQL rejects updates/deletes to stored source/line/version snapshots, insertion into sealed output, and run identity changes. New lines bind valid source references and derive minimum-start/maximum-end advisory timing in SQL.
- Every edit produces a complete immutable snapshot with stable line IDs across revisions. Stale `expectedVersion` returns `RECAP_VERSION_CONFLICT`.
- Exports contain selected-version narration only: UTF-8, normalized controls, blank LF separators, final LF. No metadata or storage assets are added.
- Owner, project and asset association remain checked on API reads/exports/mutations and worker execution. Super Admin has no cross-owner bypass. Writes require CSRF.

## Executed verification environment

Application tests used `capdub_phase4d_test`; browser tests used `capdub_phase4d_e2e_test`; final fresh migration verification used `capdub_phase4d_migration_test`. All are isolated databases on the existing loopback PostgreSQL at port 5433. Mock workers used the existing loopback Redis at port 6386 with dedicated `capdub-phase4d-*-test` prefixes and per-case random test prefixes.

The existing Playwright harness starts disposable API/frontend processes at loopback 3003/5183, refuses reuse of existing listeners, and proxies test API traffic from per-test loopback socket addresses. Build output was isolated in ignored `var/phase4d-build`; the existing preview `dist/` was not overwritten. Synthetic transcript fixtures provide completed source documents; browser tests do not claim real media upload/transcription. The translation and recap providers are deterministic visibly marked mocks. Adapter wire tests inject synthetic fetch responses; existing AI gateway transport tests use their local mock HTTP server, with no external provider/network access.

## Executed commands and outcomes

Commands used `set -a; source .env.phase4d-test; set +a` for the test-only environment unless otherwise stated.

| Command/check | Observed result |
|---|---|
| `npm run db:migrate && npm run db:migrate && npm run db:seed` on application test DB | Passed; migration application and replay/seed completed |
| `DATABASE_URL=…/capdub_phase4d_e2e_test npm run db:migrate` and `npm run db:seed` | Passed |
| Fresh `capdub_phase4d_migration_test`: `npm run db:migrate && npm run db:migrate && npm run db:seed` | Passed with final migration definition and replay |
| `npx vitest run tests/recap tests/api/recap.test.ts tests/translation tests/api/translation.test.ts tests/ai` | **12 files, 192 tests passed**; 113.37 seconds reported by Vitest |
| Final affected `npx vitest run tests/recap tests/api/recap.test.ts` | **3 files, 24 tests passed**; 31.11 seconds, including the added pre-send release/explicit retry case and final SQL guards |
| `npm run typecheck:server` | Passed initially and after final backend changes |
| `npm run build -- --outDir var/phase4d-build` | Passed initially and again after UI readability changes; final Vite build 245 modules, 12.51 seconds |
| `node scripts/check-localization.mjs` | **11 namespaces, 1,103 English keys matched to Myanmar; 0 errors; 19 existing English-literal warnings** |

The combined run plus the additional final regression case covers **193 distinct passing Vitest cases**. This is combined executed evidence from the broad run and affected rerun, not a claim that one command ran 193 cases. Recap domain/API coverage is 24 cases (6 core, 16 integration, 2 HTTP); the dedicated adapter suite is included in the 192-case broad run.

During parallel implementation, the first application/browser migration applied an earlier `recap_bind_source` definition with a per-insert count guard before its final indexed admission-closure version was written. Both isolated databases were explicitly updated with `CREATE OR REPLACE FUNCTION` extracted from the final migration plus `CREATE INDEX IF NOT EXISTS recap_idempotency_run`; the final affected tests ran against those definitions. A third fresh isolated database then applied/replayed the complete final migration successfully. Earlier migration files were not edited.

The final recap suites exercise multi-batch assembly, source references and derived timing, selected transcript/translation revision pinning after later edits, language derivation and generic targets, all presets, concurrent same-key and semantic alias replay, unique script/usage publication, all four manual edit operations, historical read/export, stale edits, SQL immutability/insertion guards, pre-send release and explicit retry, definitive rejection with completed neighbor reuse, ambiguous timeout refusal, expired sent-lease fencing/unique charge, cross-domain budget guard, owner/unready-source/unlinked-asset denial, cancellation/kill-switch and an actual removed BullMQ delivery recovered from the durable outbox.

## Browser verification

The initial six-viewport browser attempt was interrupted after the first scenario reached saved transcript-derived recap revision 5, historical revision viewing, all editing operations and TXT download, then failed while creating a translation source. The test had not explicitly selected the translation target after reload and submitted EN→EN, which the existing translation UI correctly refused. The fixture was corrected to select source EN and target MY explicitly. This was a test setup failure, not a passing browser result.

A first restart refused port 3003 because cancelling the prior command left its own disposable test API/frontend child processes alive. Only those positively identified child processes from this invocation were terminated; no pre-existing service was restarted. The next run used the harness's fresh-process policy.

Final command: `DATABASE_URL=…/capdub_phase4d_e2e_test CAPDUB_E2E_BUILD=var/phase4d-build npx playwright test tests/e2e/recap.spec.ts`. Result: **6/6 passed in 3.2 minutes**, at 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740.

Each scenario executed real API/PostgreSQL/BullMQ mock generation from transcript and translation sources; verified source grounding, the `MOCK_RECAP` marker, EN/MY locale changes and draft preservation through polling; saved a text edit, inserted a connective line, reordered and deleted it; selected the original immutable draft; downloaded revision-5 TXT containing the saved narration; and reloaded to confirm saved revision/text persistence. Myanmar pages had no document horizontal overflow. EN/MY error-key coverage was asserted.

Screenshots `recap-en.png` and `recap-my.png` are under ignored `test-results/<worker-pid>/artifacts/recap-…-<viewport>/`. Full-panel captures are clipped below the visible portion of the nested scrolling workspace and do not alone establish editor visibility. A separate managed Chromium session on disposable review API/frontend ports 3014/5199 opened the actual production artifact and visually inspected visible script lines, source-grounding controls and advisory timing at 1440×900 and Myanmar at 360×740. The latter measured document width/scroll width **360/360** with three real mock lines; textareas and edit/reorder/delete controls were visible in the stacked layout. The synthetic review account and throwaway script were removed afterward, and the disposable review processes were stopped.

## Known limitations

- No commercial provider, commercial quality, invoice/cost accuracy, real movie narration, native-speaker linguistic review, latency or production-capacity claim. `MOCK_RECAP` output is synthetic test data.
- Referencing valid source segments establishes traceable provenance, not proof that generated narrative statements are semantically faithful.
- Length bounds are per batch. Long sources produce proportionally more lines; there is no whole-movie word-count/duration guarantee, cross-batch narrative planning or deduplication.
- Exactly-once commercial charging cannot be guaranteed across network/process crashes. Unknown sent work requires investigation; no force-retry is offered.
- Pricing/context/output configuration is required. Conservative byte-based estimates can exceed final token usage; absent provider usage retains estimates.
- Admission and final revision assembly materialize a complete bounded source/script. Up to 100,000 input segments are accepted, but production-scale memory/database performance is not certified.
- Unsaved drafts persist only while the panel is mounted; reload restores saved versions.
- Timings are advisory source spans only. No narration duration estimation, alignment, retiming, speech, dubbing or rendering exists.
- Browser coverage uses Chromium. Safari/WebKit behavior and native-speaker typography certification remain unverified.
- Vite/Rollup emitted existing Zod pure-annotation warnings. The first non-production-environment build also reported a main chunk over 500 KB; the final production artifact built successfully.

## Stop boundary

Phase 4D only. Retain migration 0011, pinned sources, immutable script versions, attempts, usage and reservations on application rollback. No voice synthesis, dubbing, alignment, Remotion, rendering, billing, payments or production deployment. All changes remain uncommitted for review.
