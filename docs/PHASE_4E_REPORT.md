# Phase 4E report — Voice synthesis and dubbing

## Scope and boundary

Phase 4E adds configured gateway voices, versioned Vibi Pro TTS and deterministic mock audio, durable dubbing/preview runs, raw and loudness-normalized audio artifacts, measured timeline placement, immutable regenerated voiceover versions, combined WAV, synchronized SRT/VTT, owner-scoped APIs and a bilingual Transcript Studio Dubbing panel. Changes remain uncommitted on the existing branch. No provider call with real credentials, service restart, production deployment, video rendering/composition, billing, payments, Remotion, branch change, commit or push was performed.

## Changed files

| Area | Files |
|---|---|
| Contract and gateway | Added `shared/voice.ts`, `server/ai/voice-adapters.ts`; changed `shared/ai.ts`, `server/ai/{config,gateway,routes,service}.ts` |
| Durable voice engine | Added `server/voice/{accounting,audio,index,queue,routes,schema,service,timeline,worker}.ts`; changed `server/{app,recap,transcription,translation}/…`, `server/storage/{s3,types}.ts`, `package.json`, `.gitignore` |
| Database | Added `migrations/0012_phase4e_voice.sql`; appended migration journal |
| Administration | Changed `src/components/admin/AiProviderAdmin.tsx`, `src/lib/aiAdmin.ts`, `src/locales/{en,my}/ai.json` |
| Transcript Studio | Added `src/components/DubbingPanel.{tsx,css}`, `src/lib/{voice,voiceLocale}.ts`, `src/locales/{en,my}/voice.json`; changed `src/components/TranscriptWorkspace.tsx` |
| Tests | Added `tests/ai/voice-adapters.test.ts`, `tests/voice/{core.test,fixtures.ts,integration.test.ts}`, `tests/api/voice.test.ts`, `tests/e2e/voice.spec.ts` |
| Documentation | Added this report and `docs/VOICE_ARCHITECTURE.md`; updated `docs/IMPLEMENTATION_PLAN.md` and `docs/AI_PROVIDER_GATEWAY.md` |

The ignored repository-local `.env.phase4e-test` contains isolated `_test` database/storage configuration and a synthetic credential encryption key; no real provider key/voice is configured. The standalone consumer is `npm run worker:voice`.

## Behavior and invariants

- A dubbing run pins one completed recap script revision, owner/project, entire voice config and configured provider/model/price plus contract/adapter versions. The provider voice ID, language code, model ID and settings are database configuration, not hardcoded adapter values.
- `vibi_tts` makes a single bounded synthesis call, then fetches its same-origin allowlisted HTTPS `audio_url` with the same credential. Redirects are disabled. `mock_tts` creates a playable mono PCM tone WAV visibly marked synthetic; it is not speech.
- PostgreSQL owns runs, per-line batches, attempts, leases, outbox, reservations, artifacts and immutable versions. BullMQ transports generation IDs; the reconciler repairs missing deliveries and startup/periodic recovery fences expired leases.
- Idempotency and semantic aliases reuse runs. Regenerating one line reuses all neighboring audio, recomputes every placement, combined voiceover and caption for the next version, and retains earlier versions.
- Provider success is reconciled once raw bytes are durably stored. Normalization retries reuse retained raw bytes, never re-synthesize. Confirmed provider success with lost audio storage is nonretryable, preventing rebilling. Sent unknown outcomes are marked `outcome_unknown` and never blindly retried. Definitive rate-limit rejections can retry up to three attempts.
- Voice synthesis reserves configured USD-per-1,000-character cost before the provider call and reconciles provider-reported character use or exact Unicode code-point text length after. Reservations across transcription, translation, recap and voice share the existing advisory budget lock. Pricing is estimate-only, not real-money billing.
- Raw audio remains stored separately. FFprobe validates one audio stream/no video and supplies measured integer microsecond duration; FFmpeg normalizes to mono 48 kHz PCM WAV at pinned integrated −16 LUFS / true peak −1 dB. Probe, normalization and assembly failures are durable stable errors.
- Sequential placement starts line one at its advisory start or zero; next start is max(previous measured end + configured 200,000 µs gap, advisory start). End uses measured normalized duration. Advisory overflow remains visible; lines are never trimmed, sped up or padded to fit their advisory windows.
- The combined private WAV inserts silence per placements. Captions derive from same placement data. Each immutable version retains the total timeline end, combined artifact, placements and SRT/VTT. An owner-authorized voice preview uses a fixed short sample and caches per owner + voice/provider snapshot + sample text.
- Existing private S3-compatible storage is used at owner-scoped `final/{owner}/voice/{run}/…` keys. Raw/normalized/combined artifacts retain SHA-256, provider ETag, size, MIME and real duration. Artifacts charge the existing owner's generated-media quota. No purging/retention job is enabled.
- Admin voice CRUD is Super Admin-only, model-bound, audited and does not seed actual provider voices. Owner reads/exports/playback/regeneration remain owner-scoped even for Super Admin users. Mutations use CSRF protection.

## Executed verification environment and commands

Application integration and browser suites use dedicated `capdub_phase4e_test` / `capdub_phase4e_e2e_test` PostgreSQL databases on the existing loopback PostgreSQL port 5433, existing loopback Redis port 6386 with `capdub-phase4e-voice-test` queue prefix, and an isolated `capdub-phase4e-test` object-storage bucket on existing local RustFS port 9000. Storage setup verified configured private-bucket guarantees via the existing test setup script. FFmpeg/FFprobe run against generated synthetic fixtures. Browser harness starts disposable API/frontend processes on loopback ports 3003/5183 and compiled Vite preview from `var/phase4e-build`. No provider test reaches external network; adapter fetch tests are injected and all durable fixtures use deterministic `mock_tts` tones.

A combined migration/unit/integration/API run on 2026-12-01 passed: 16 Vitest files, 274 tests (the 81 voice-specific cases are separately recorded below; do not add counts as if one command ran 355).

| Command/check | Observed result |
|---|---|
| `set -a; source .env.phase4e-test; set +a; npm run db:migrate && npm run db:migrate && npm run db:seed && npx tsx scripts/setup-storage.ts` | Passed. Both migration applications and seed succeeded; local setup verified public-access protections, anonymous read/list denial and exact-origin CORS. |
| Fresh isolated `capdub_phase4e_migration_test`: `npm run db:migrate && npm run db:migrate && npm run db:seed` | Passed on 2026-12-01. Migration was applied, replayed, and seeded on the fresh database. |
| `set -a; source .env.phase4e-test; set +a; npx vitest run tests/ai/voice-adapters.test.ts tests/voice/core.test.ts tests/voice/integration.test.ts tests/api/voice.test.ts` | **4 files, 81 tests passed**, 67.15 seconds. Real isolated Postgres, private RustFS, FFmpeg/FFprobe; no network calls to providers. |
| `set -a; source .env.phase4e-test; set +a; npx vitest run tests/voice tests/api/voice.test.ts tests/recap tests/api/recap.test.ts tests/translation tests/api/translation.test.ts tests/ai` | **16 files, 274 tests passed**, 111.22 seconds. Covers the new voice code plus recap, translation and gateway regressions. |
| `set -a; source .env.phase4e-test; set +a; npm run typecheck:server` | Passed (no diagnostics). |
| `set -a; source .env.phase4e-test; set +a; npm run build -- --outDir var/phase4e-build` | Passed: `tsc -b` and Vite production build (252 modules, 8.13 seconds). Build output stayed outside `dist/`. Existing Zod/Rollup pure-annotation notices remain; main minified JS chunk is 546.46 kB (>500 kB warning). |
| `set -a; source .env.phase4e-test; set +a; node scripts/check-localization.mjs` | Passed: 12 namespaces, 1,224 English keys matched to Myanmar, 0 errors. 19 existing English-literal warnings remain (18 existing transcript strings, `noopener noreferrer`). |
| `CAPDUB_E2E_BUILD=var/phase4e-build npx playwright test tests/e2e/voice.spec.ts` | **6/6 browser scenarios passed** on 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740, 3.9 minutes. One preceding fixture-only run failed because the browser asserted that `MOCK_RECAP` source narration should survive a deliberate human fixture edit to `Synthetic narration one.`; the incorrect assertion was removed, then all six passed. |
| `CAPDUB_E2E_BUILD=var/phase4e-build npx playwright test tests/e2e/voice.spec.ts --project=desktop --project=small-mobile` | After extending the completed spec with synthetic Super Admin voice-form visual inspection: **2/2 passed**, 1.6 minutes. Verified the loaded synthetic voice configuration in English/Myanmar at 1440×900 and 360×740. No save/mutation performed. |

Browser workflow evidence: voice preview caching, user-consent gates, safe pre-send failure and retry after model re-enable, playable audio metadata and playback, synthetic provenance, selected-line regeneration with immutable historical version, WAV/SRT/VTT downloads, locale switch/reload recovery, queued regeneration cancel and preservation of old active audio, and Super Admin model-bound voice form. Admin screenshots inspected directly: `test-results/3254961/artifacts/voice-dubbing-consent-cach-0487c-orts-cancellation-and-EN-MY-desktop/voice-admin-{en,my}.png` and `test-results/3255499/artifacts/voice-dubbing-consent-cach-0487c-orts-cancellation-and-EN-MY-small-mobile/voice-admin-{en,my}.png`. Synthetic voice is visibly labelled as tones, not speech. The Playwright log reports an existing `pg` client-query deprecation warning during cleanup; tests passed.

## Known limitations

- No live Vibi Pro/ElevenLabs request, real provider credential, commercial speech quality, native-speaker linguistic review, invoice accuracy or real-cost accuracy was tested. Mock samples are tones, not human speech.
- Exactly-once commercial charging cannot be guaranteed across provider/network/process crashes. Expired sent work stays unknown and has no unsafe force-retry. A crash around successful response before raw object/database persistence may leave an orphan object and require operator investigation.
- FFmpeg/FFprobe are bounded with `prlimit`, timeouts and file/pipe protocol restrictions; this per-process resource sandbox is not a production container isolation boundary. Abrupt worker termination may leave private local temp directories. Orphaned uploaded objects are not automatically purged.
- Audio guards (1,000 lines, 8,000 code points/line, 600 seconds/line, 7,200 seconds combined, file/temp/disk ceilings) are input/resource bounds; production capacity is not certified.
- Script line timing is advisory. Actual speech can overrun its suggested window; only measured start/end/overflow and synchronized exports report the result. Captions retain the established millisecond resolution.
- Browser evidence is Chromium-only; WebKit/Safari, production object storage/R2 and native-speaker typography are not verified.
- A failed fresh-migration proof attempt used a one-off Node `import('./db/client.ts')` and failed due to an ESM `.js` resolution mismatch, then incorrectly composed `DATABASE_URL` from the URI's parent and attempted host `base`. No migrations or data were changed by that failed attempt. The subsequent correct isolated fresh database `capdub_phase4e_migration_test` completed replay/seed successfully.

## Stop boundary

No Remotion, video composition/rendering, billing, payments or production deployment. No systemd/service action, protected port, commit, push or branch change. Retain migration 0012, run/attempt/version/accounting records and stored voice artifacts on application rollback. All changes remain uncommitted for Muse review.
