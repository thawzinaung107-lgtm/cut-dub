# Phase 2B report — Project management and persistence

## Scope and checkpoint

Branch: `feat/phase-2b-project-persistence`, created from verified Phase 2A final commit `7e6ad530335a651b445ca5faab6c2a48e39e2692`. Earlier checkpoints remain `5ee68f6`, `bfd5776`, `98353b596e`. Phase 2B implementation: `9290ef0b235381937f4e125f823019017f777799`. This report records completion without approving any subsequent phase.

Verified preflight: clean Phase 2A working tree; five auth tests passed on a freshly created isolated database; TypeScript/frontend build passed before edits. Existing preview on 5180 and loopback PostgreSQL container were observed. No existing environment file or secret was overwritten; no Caddy, unrelated service/container or production database configuration changed.

## Implemented functionality

- Normalized `projects`, `project_settings`, `project_drafts`, `project_revisions`, `project_activity` and `project_idempotency` tables.
- UUID ownership, metadata, workflow status, source/target language, aspect/resolution, lifecycle UTC timestamps, last-opened time, revision and wizard-step persistence.
- Shared versioned Zod state contract v1; relational metadata separated from JSONB wizard/editor state.
- Private authenticated create/list/details/update/duplicate/archive/unarchive/soft-delete/restore/draft/history/restore-history APIs. Concrete methods and payloads are in API_CONTRACTS.
- Server pagination/search/type/status/sort, strict validation, session+CSRF guards, owner-only reads/writes including Admin/Super Admin, transactions, row locks, optimistic revisions and UUID request replay/fingerprints.
- Real dashboard cards, Recent/All/Archived/Trash, management dialogs and actions, filters/sorting/pagination, loading/empty/error/retry states; hardcoded recent projects removed.
- Persisted five-step wizard and editor preferences; `/projects/:id` reload/reopen; Save and exit; honest local source selection and unavailable render/AI labels.
- Debounced single-flight autosave, stable network retry keys, visible status, scoped seven-day local recovery, navigation warnings, explicit conflict choices, late response guards, latest-30 revision retention and revision-history UI.
- Two existing browser auth bugs fixed: duplicate verification effect under Strict Mode and bodyless logout carrying JSON content type. Real E2E registration/verification/login/logout now exercises these paths.

## Migration results

Migration `0001_gorgeous_paibok.sql` applied successfully to `capdub_phase2b_test` and `capdub_phase2b_e2e_test`. Repeat migration execution succeeded without duplicate schema work. Tests check migration journal, required tables, constraints, indexes and UTC timestamps. Both databases are isolated within the existing PostgreSQL 17 container on `127.0.0.1:5433`. Phase 2A development database was not migrated; no destructive down migration or customer data operation occurred.

## Verification evidence

- Backend strict TypeScript and frontend TypeScript passed after integration.
- Real PostgreSQL integration: 15 passed (five authentication regressions, ten project tests).
- Core Playwright scenarios: 15 passed, three at each of 1440×900, 1280×720, 768×800, 390×844 and 360×740.
- Additional logout return/navigation/cross-user recovery scenario: five passed, one per requested viewport. Total committed Playwright acceptance: 20 passed across the five viewports, executed in isolated per-viewport runs.
- Browser tests exercise lifecycle dialogs, refresh persistence, editor preference reopening, explicit save retry, offline recovery, two-tab conflicts, concurrent duplicate requests and delayed-response protection. Requests are real except intentional network failure/delay injection. The added privacy scenario proves same-user wizard restoration after logout/login, cancel/confirm unsaved navigation, and 404/no recovery exposure for a different signed-in user.
- Production dependency audit: zero vulnerabilities at Phase 2B check. Development-only Drizzle toolchain advisories remain documented in SECURITY.
- Preview build checks write outside `dist/`; preview PID/port preserved. No production deployment was performed.
- Repeatable verification script passed: migration twice, seed, server/frontend types, all 15 API tests, and out-of-preview Vite production build. Build emits a >500 kB chunk warning (about 632 kB before gzip/179 kB gzip) from shared validation; no warning is suppressed. Rollup reports non-fatal dependency annotation warnings.
- Focused API regression verifies Video Editor projects start in the editor rather than wizard. Mobile dashboard screenshot was visually inspected with viewport-fit cover, filters and library.

## Host resources

| Measurement | Before | During browser verification |
|---|---|---|
| vCPU | 4 | 4 |
| Total RAM | 7.8 GiB | 7.8 GiB |
| Available RAM | 5.8 GiB | 5.2 GiB |
| Disk free | 77 GiB | 76 GiB |

Observed PostgreSQL container memory approximately 60 MiB during verification; no new containers. Browser tests temporarily own 3002/5182 on loopback. Existing preview remains on 5180. Resource readings are host-wide snapshots, not attribution solely to this change.

## Files and decisions

New runtime contracts/modules: `shared/projects.ts`, `db/project-schema.ts`, `server/projects/{validation,service,routes}.ts`, `src/lib/{projects,projectMessages,workspaceMessages,useProjectDraft}.ts`, `src/components/ProjectWorkspace.tsx`, dashboard stylesheet. Existing App, Dashboard, Wizard, Editor, auth client/verification screen, schema export, API registration, Vite config and styles are integrated. New tests/config/scripts: project API suite, committed Playwright suite, Playwright/Vitest configs and `scripts/test-phase2b.sh`. Migration SQL/snapshots/journal updated. Five new Phase 2B docs and six foundation docs updated.

Offset pagination is appropriate for this first bounded dashboard; live edits can shift pages. Conflicts use an explicit whole-document choice, not automatic merge. Replay/activity records retain owner lifetime pending an approved operational purge policy. Current wizard step is canonical in versioned JSON rather than duplicated relationally.

## Remaining placeholders and limitations

No uploaded bytes, private object storage, actual media playback/clip editing, generated captions/translation/voice/script, timeline processing or rendering/export exist. Editor preview/timeline are clearly labeled placeholders and processing actions are disabled. No Redis, queues, FFmpeg, Remotion, AI, billing or production rollout was started.

New dashboard strings have EN/MY catalogs; workspace strings are centralized in English for Phase 2C translation. Full responsive editor redesign remains outside scope; compact project management and tested auth/project controls fit the requested viewports. Local recovery is not encrypted against someone with same-browser developer-tool access. Seven-day recovery expiration is lazy on project reopening. No hard delete or automated retention service exists.

Production SMTP/TLS, tenant/workspace sharing, support/admin access, legal retention, maximum media limits and production rollout remain separate product/operations decisions. No project privacy bypass is implicitly granted by roles.

## Rollback and phase gate

Run verified Phase 2A from `7e6ad53033` in a separate checkout/build target. Stop only Phase 2B-owned test/dev processes; retain additive project tables/data, which Phase 2A ignores. Back up before any separately approved destructive removal. Never reset the shared database, drop the container, prune Docker, overwrite secrets or modify Caddy. Details in DEPLOYMENT.

Stop after Phase 2B. Phase 2C, media uploads/object storage, Redis/BullMQ, FFmpeg, Remotion, AI providers, billing and production deployment require approval.
