# Phase 4A report — AI provider gateway

## Status

Phase 4A is implemented on branch `feat/phase-4a-ai-provider-gateway`. This phase stops at a provider gateway and Super Admin management surface. It does not start transcription, visual AI, recap generation, translation, voice generation, dubbing, final rendering, billing or deployment.

Rollback boundary: `rollback/phase-3c-before-4a` at the Phase 3C completion state. The Phase 4A migration is additive and must be rolled back by application version, not by dropping tables or deleting credentials/artifacts.

## Delivered

- Migration `0007_phase4a_ai_providers.sql`: providers, encrypted credential metadata, models, capability routes, health checks, usage records, per-attempt records and audit events.
- `server/ai/credentials.ts`: AES-256-GCM versioned credential envelope with key rotation support and fail-closed parsing.
- `server/ai/destination.ts`: DNS/IP SSRF policy, exact internal development allowlist and redirect rejection.
- `server/ai/adapters.ts`: OpenAI-compatible chat/responses adapter boundary plus deterministic mock protocol. No provider SDK was added.
- `server/ai/gateway.ts`: capability routing, explicit fallback authorization, retry classification, cancellation, usage recording, integer micro-USD cost estimates and kill switch/budget guards.
- `server/ai/connection-test.ts`: sanitized connectivity result with distinct credential, endpoint, timeout, rate-limit and server outcomes; connectivity does not claim inference.
- `server/ai/service.ts` and `server/ai/routes.ts`: authenticated Super Admin CRUD and generation API.
- `shared/ai.ts`: closed protocol/capability vocabulary, wire schemas, stable errors and the Phase 4B transcription contract only.
- `src/components/admin/AiProviderAdmin.tsx`: bilingual provider/model/routing/usage console at `/admin/ai`, hidden from non-Super-Admins and responsive down to 360px.

## State and request invariants

Providers are `unknown`, `healthy`, `degraded`, `unhealthy` or `unconfigured`; health is operator-visible and never treated as proof of inference quality. Routes are purpose-specific. A route may name a primary model and an explicitly authorized fallback. A fallback is never implicit and an unauthorized fallback is rejected, not silently ignored.

Every request has a correlation UUID. Preflight failures record zero provider attempts; actual network calls record each retry count. Retryable upstream errors are bounded by global and provider retry limits. Credential decryption failures are non-retryable and sanitized to `AI_CREDENTIAL_UNAVAILABLE`.

## End-to-end evidence

The deterministic mock provider listens on a random loopback port and implements the real OpenAI-compatible `/v1/models` and `/v1/chat/completions` shapes. The gateway uses the real adapter and SSRF allowlist; it does not short-circuit the mock.

- Text generation returned `[MOCK_AI_OUTPUT:test-data]`, provider token usage `(17 input, 23 output, 5 cached)`, and a completed usage row.
- Structured JSON returned a parsed object and rejected invalid JSON as `AI_RESPONSE_INVALID`.
- Invalid credentials, rate limits, provider 5xx, oversized bodies, malformed JSON, timeout and network interruption are classified without leaking upstream bodies.
- An oversized prompt made zero mock requests.
- Unrouted translation returned `503 AI_ROUTE_UNAVAILABLE`; no different capability was selected.
- `routes/preview` returns an empty candidate list for an unrouted purpose.
- Unauthorized fallback configuration returned 400; an authorized fallback exposes two candidates in order.
- Cost arithmetic uses integer micro-USD: the covered decimal case is `525` micro-USD, not a floating-point approximation.

## Verification evidence

| Check | Result |
|---|---|
| `npx vitest run tests/ai/` | 3 files, 32 tests passed |
| `npx vitest run tests/api tests/storage` | 7 files, 63 tests passed |
| `npx tsc -p tsconfig.server.json` | passed |
| `npx tsc -b` | passed |
| `node scripts/check-localization.mjs` | 791 EN keys, 0 errors; one pre-existing `noopener noreferrer` warning |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |
| Migration on isolated `capdub_phase4a_test`, `capdub_phase3c_test`, `capdub_phase3c_e2e_test`, `capdub_phase4a_review_test` | passed; applied constraint is `attempts >= 0` |

The test database was recreated as `capdub_phase4a_test` before the final AI run to remove stale rows from earlier attempts. The test harness deletes its route singleton and provider fixtures after each test and uses a unique owner/email namespace per test process.

## UI / browser evidence

Captured on an isolated Phase 4A review stack: API `127.0.0.1:3009` over `capdub_phase4a_review_test`, frontend `127.0.0.1:5199` serving `/tmp/capdub-phase4a-build`, and the fixed-port mock provider on `127.0.0.1:9010` named in `AI_INTERNAL_ALLOWLIST`. Phase 3C review (`:3008`/`:5198`) and the public preview (`:5180`) stayed up throughout; PostgreSQL `5433`, Valkey `6386` and storage `9000` were untouched.

Observed in the browser against the real API:

- Super Admin navigation shows `AI providers`, and `/admin/ai` renders the console in the existing white/light-blue/black design system with Plus Jakarta Sans.
- Creating a provider through the UI produced `credentialMask` `tes••••••tial` and `credentialVersion` `1`; the plaintext never appeared.
- Adding a model with pricing and capabilities worked; `Google Gemini`, `ElevenLabs` and the non-executable capabilities are rendered disabled and labelled "interface only" rather than selectable.
- A live generation request through `/api/v1/ai/generate` returned `[MOCK_AI_OUTPUT:test-data]`, provider-reported usage `(17 input, 23 output, 5 cached)`, `attemptCount: 1` and a correlation id, executed by the real OpenAI-compatible adapter over the SSRF allowlist.
- `Test connection` returned `result: success`, `latencyMs: 8`, `modelCount: 1` and `inferenceVerified: false` — it explicitly does not claim inference works.
- The provider row then showed `Healthy`, derived from that check, not from a hard-coded label.
- Usage summary reported `1` request and the token totals for the window.
- The Myanmar view translated the whole console, including card labels and buttons.
- An `admin` (not Super Admin) account received `403 FORBIDDEN` from `/api/v1/admin/ai/providers`, had no `AI providers` entry in either navigation, and `/admin/ai` fell through to the ordinary dashboard.

Responsive verification measured real layout, not just rendering:

| Viewport | Document overflow | Bottom-nav label overflow |
|---|---|---|
| 1440×900 | none | none |
| 390×844 | none | none |
| 360×740 | none | none |

Two defects found only by measuring, both fixed:

1. The bottom-navigation processing label was inside a `<span>` and inherited the 18 px icon size, overflowing its cell. The large size is now scoped to `span[aria-hidden]`, and labels are single-line with ellipsis.
2. A Super Admin had no mobile path to the console, and adding a seventh item at 360 px overflowed the fixed six-column grid. The bar now sizes its columns to its item count and uses compact labels (`Create`, `Processing`) below 400 px, with the full wording kept on the sidebar and as accessible names.

## Security review

- Credentials are encrypted at rest and masked in DTOs, audit records and usage rows.
- Admin and regular users cannot reach provider administration; Super Admin is required even for reads.
- CSRF is required on all mutations; rate limits remain enabled.
- SSRF checks apply before every adapter request. Public destinations require HTTPS; the only HTTP exception is an explicit exact host:port development allowlist.
- Redirects are rejected; provider response size and request duration are bounded.
- No arbitrary command or shell execution exists in this phase.
- No commercial credential or external endpoint was used in verification.

## Known limitations and next approval boundary

- No live commercial-provider test; mock protocol is the only end-to-end provider evidence.
- No Gemini or ElevenLabs adapter.
- No asynchronous AI job queue; generation is bounded request/response and should move behind a durable job boundary before long-running production workloads.
- No billing ledger or production cost enforcement beyond configurable guard thresholds.
- No browser screenshot captured in this run.
- Do not begin Phase 4B AI execution, transcription, translation, voice, dubbing, rendering, billing or deployment without explicit approval.

## Rollback

1. Stop only the Phase 4A API build/process; do not stop the existing Phase 3C worker or preview services.
2. Deploy the prior Phase 3C application commit `ef7865a`/`cc38fe0` lineage as appropriate for the deployment target.
3. Keep migration `0007` tables and encrypted rows intact. Do not drop them, clear storage, or purge usage/audit history.
4. Re-enable the Phase 4A build only after `AI_CREDENTIAL_KEYS` and `AI_CREDENTIAL_ACTIVE_KEY_ID` are validated and the isolated AI tests pass.

Safe local checks:

```sh
npm run typecheck:server
npx tsc -b
node scripts/check-localization.mjs
NODE_ENV=test DATABASE_URL=postgresql://.../capdub_phase4a_test \
  AI_CREDENTIAL_KEYS='testkey:<32-byte-base64>' AI_CREDENTIAL_ACTIVE_KEY_ID=testkey \
  npx vitest run tests/ai/
```

## Pre-existing regression found and fixed

The non-root processing suite surfaced a real Phase 3C defect unrelated to the AI gateway: the worker-local verified source cache in `server/processing/workspace.ts` could serve bytes after the private object had been deleted from storage. A job whose source was removed between stages reported success instead of a retryable `STORAGE_UNAVAILABLE`, and after the presence check was added it instead reported a permanent `STORAGE_INTEGRITY_FAILED`, which would have permanently rejected genuinely retryable infrastructure failures.

`acquireSource` now performs a `head` on the private object before every cache decision and distinguishes the two outcomes:

- Object absent → `STORAGE_UNAVAILABLE`, retryable. The cached copy is dropped; the job retries and succeeds once the object is restored.
- Object present but its size/ETag no longer match the recorded source identity → `STORAGE_INTEGRITY_FAILED`, permanent.

The cache still avoids repeated downloads for a genuinely present source, so the Phase 3C efficiency work is preserved. Covered by `tests/processing/intelligence.test.ts` "retries a missing private source only after its object is restored".
