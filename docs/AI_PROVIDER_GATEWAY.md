# AI provider gateway — Phase 4A

Phase 4A added a provider-neutral execution gateway and a Super Admin console. Phase 4E separately implements versioned voice synthesis through a dedicated durable domain, not the generic text-generation route. Executable features are listed in each phase's sections below.

No external provider is contacted by this phase's own evidence: all execution proof runs against an in-process deterministic mock provider (`tests/ai/mock-provider.ts`) that speaks the real OpenAI-compatible wire protocol, so the production adapter, SSRF policy and gateway execute unchanged.

## Scope boundary

| Implemented in 4A | Interface only in 4A |
|---|---|
| `openai_chat`, `openai_responses`, `mock` text protocols | `gemini`, `elevenlabs` text protocols |
| `text_generation`, `structured_json` | `vision`, `speech_to_text`, `text_to_speech`, `translation`, `embeddings` |
| Provider/model/route CRUD, credential storage, connection test, usage and cost summary | Transcription, visual analysis, recap, translation, voice, dubbing, clip selection |
~
Phase 4E subsequently added dedicated `vibi_tts` and deterministic `mock_tts` protocols for `text_to_speech`, administered with model-bound voice records and configured character pricing. Execution is only through the durable voice API; generic `/api/v1/ai/generate` continues to reject speech-to-text, translation, recap and text-to-speech.

`IMPLEMENTED_CAPABILITIES` and `IMPLEMENTED_PROTOCOLS` in `shared/ai.ts` are the single source of truth; the catalogue endpoint reports them so the console can label an unimplemented capability as "interface only" instead of implying support.

## Credential storage

AES-256-GCM, one fresh 96-bit IV per write, with the format version and key id bound as additional authenticated data:

```
v1.<keyId>.<iv-b64url>.<tag-b64url>.<ciphertext-b64url>
```

- `AI_CREDENTIAL_KEYS` holds `id:base64key` pairs (32-byte keys); `AI_CREDENTIAL_ACTIVE_KEY_ID` selects the write key.
- Rotation: add a new key, switch the active id, re-encrypt on next write. Ciphertexts whose key id is still configured keep decrypting; an unknown key id is `AI_CREDENTIAL_KEY_UNKNOWN`.
- A stored credential always carries its mask and key id together (enforced by a table `CHECK`).
- The plaintext is never returned by any endpoint, never logged, and never written to audit or usage rows. The DTO exposes only `credentialMask` (`sk-••••••mnop`).
- A credential that cannot be decrypted is an operator fault: the gateway reports `AI_CREDENTIAL_UNAVAILABLE` and does not retry or fall back.

Missing key configuration fails closed before any request is served.

## Destination policy (SSRF)

`server/ai/destination.ts` resolves the hostname before connecting and rejects, in order:

1. Malformed URLs, embedded credentials, fragments.
2. Cloud metadata hostnames.
3. Any destination whose resolved addresses are private, loopback, link-local, CGNAT, multicast, reserved or IPv6 unique-local.
4. Any scheme other than HTTPS.

Redirects are refused outright (`redirect: 'error'`); the redirect helper exists for adapters that must follow one and re-applies the same policy to the target.

The only exception is `AI_INTERNAL_ALLOWLIST`, an exact `host:port` operator allowlist for an internal development endpoint. An allowlisted entry may use plain HTTP; it is the single, auditable place where that transport is accepted. Production configuration leaves the allowlist empty.

`joinProviderUrl` takes a fixed path segment, not caller-supplied text, and rejects a base URL that would be escaped by `//`, `..` or an absolute override. No endpoint accepts raw FFmpeg-style or shell-style arguments.

## Request execution

`generateText(ownerId, request, signal)`:

1. Validates the request (`aiGenerateRequestSchema`). Prompt bytes, message count and JSON-schema validity are checked before any network call: an oversized prompt performs zero provider requests (asserted by test).
2. Applies spending guards. A guard trips at `AI_BUDGET_EXCEEDED` (429) and never silently degrades.
3. Resolves candidates from `ai_capability_routes` in administrator order. The fallback is included **only** when `fallback_authorized` is true.
4. Executes each candidate with bounded retries; only transport-classified retryable errors (429, 5xx, timeout) are retried, with exponential backoff and jitter.
5. Records every outcome (`completed`, `failed`, `cancelled`, `ambiguous`) with provider-reported usage, duration, attempt count and a correlation id.

Failure classification is stable and sanitized:

| Code | Status | Retryable |
|---|---|---|
| `AI_CREDENTIAL_INVALID` | 503 | no |
| `AI_CREDENTIAL_UNAVAILABLE` | 503 | no |
| `AI_RESPONSE_INVALID` | 503 | no |
| `AI_DESTINATION_BLOCKED` | 503 | no |
| `AI_RATE_LIMITED` | 429 | yes |
| `AI_TIMEOUT` | 503 | yes |
| `AI_PROVIDER_ERROR` | 503 | per upstream status |
| `AI_CANCELLED` | 409 | no |
| `AI_BUDGET_EXCEEDED` | 429 | no |
| `AI_ROUTE_UNAVAILABLE` | 503 | no |
| `AI_REQUEST_INVALID` / `INVALID_AI_REQUEST` | 400 | no |

A request that fails before any provider call records `attempts = 0`: the attempt count is honest rather than rounded up to 1.

## Cost accounting

`estimateCostMicros` is integer micro-USD arithmetic in `bigint` over `numeric(18,6)` price columns — no floating point touches a money value. A model without configured pricing yields `estimatedCostUsd: null` and `cost_basis: 'no_pricing'`; the console shows "not configured" rather than a zero. Usage is `provider_reported` only when the provider returned token counts; otherwise `unavailable`.

The estimate is a cost estimate for operator visibility, never an invoice, and the billing ledger remains unimplemented.

## API

Every admin endpoint requires a live session **and** `super_admin`. `admin` and `user` receive 403. CSRF is required on all mutations. Rate limits are per source address and are not weakened by any of this.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/admin/ai/catalogue` | Protocols, capabilities and what is actually implemented |
| GET | `/api/v1/admin/ai/providers` | List providers with masked credentials |
| POST | `/api/v1/admin/ai/providers` | Create provider |
| PATCH | `/api/v1/admin/ai/providers/:id` | Update name/base URL/enabled/timeouts/retries |
| PUT | `/api/v1/admin/ai/providers/:id/credential` | Set or replace the credential |
| DELETE | `/api/v1/admin/ai/providers/:id/credential` | Clear the credential |
| DELETE | `/api/v1/admin/ai/providers/:id` | Delete provider (routes referencing it are `RESTRICT`ed) |
| POST | `/api/v1/admin/ai/providers/:id/test` | Connectivity check |
| GET | `/api/v1/admin/ai/providers/:id/health` | Last 20 checks |
| GET | `/api/v1/admin/ai/models?providerId=` | List models |
| POST | `/api/v1/admin/ai/providers/:id/models` | Create model |
| PATCH | `/api/v1/admin/ai/models/:id` | Update model |
| DELETE | `/api/v1/admin/ai/models/:id` | Delete model |
| GET | `/api/v1/admin/ai/routes` | List capability routes |
| PUT | `/api/v1/admin/ai/routes` | Set a route for one purpose |
| GET | `/api/v1/admin/ai/routes/preview?purpose=` | Candidates that would run (empty when unrouted) |
| GET | `/api/v1/admin/ai/usage?window=24h\|7d\|30d` | Usage and estimated cost by purpose |
| POST | `/api/v1/ai/generate` | Authenticated generation (30/min per address) |

Route invariants enforced in `setRoute`: the model must hold the capability, the protocol must be able to execute it, a fallback is only storable when authorized, and the fallback must differ from the primary. Storing an unauthorized fallback returns 400 rather than silently dropping it.

An unrouted purpose returns 503 `AI_ROUTE_UNAVAILABLE`; it never falls back to a different capability. `routes/preview` answers "nothing would run" with an empty list, because that is an administrator question, not a failure.

## Connection test semantics

The console separates **connectivity** from **inference**. A successful `GET /v1/models` proves the endpoint answers and the credential is accepted; it does not prove a generation call will succeed or bill correctly. `inferenceVerified` is reported separately and stays false unless an actual inference call was made. This is why the UI can say "reachable" without claiming the provider works.

## Console

`src/components/admin/AiProviderAdmin.tsx`, reached at `/admin/ai` and only for a `super_admin` session. Ordinary users and admins see neither the route nor the navigation entry, and the API refuses them regardless of what the client renders. Layout is a compact workspace at 1440×900 through 360×740; the wide provider table collapses to stacked rows below the tablet breakpoint. English and Myanmar copy live in `ai.json` per locale; the localization checker covers them (791 EN keys, 0 errors).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AI_CREDENTIAL_KEYS` | — (required) | `id:base64key[,id:base64key]` |
| `AI_CREDENTIAL_ACTIVE_KEY_ID` | — (required) | Key id used for new writes |
| `AI_INTERNAL_ALLOWLIST` | empty | Exact `host:port` entries allowed over plain HTTP |
| `AI_MAX_REQUEST_MS` | 120000 | Hard ceiling per provider HTTP request |
| `AI_MAX_RESPONSE_BYTES` | 1048576 | Response size ceiling |
| `AI_MAX_RETRIES` | 3 | Retry ceiling (per-provider values are clamped) |
| `AI_RETRY_BASE_MS` / `AI_RETRY_MAX_DELAY_MS` | 500 / 8000 | Backoff bounds |
| `AI_PER_USER_DAILY_BUDGET_MICROS` | 0 | Per-user guard; 0 disables |
| `AI_GLOBAL_DAILY_BUDGET_MICROS` | 0 | Global guard; 0 disables |
| `AI_KILL_SWITCH` | false | Blocks every request |
| `AI_MAX_STRUCTURED_FIELDS` | 512 | Structured-output ceiling |

## Phase 4B contract

`transcriptionRequestSchema` in `shared/ai.ts` is defined, validated and tested now, and **no speech-to-text call is made**. It consumes the Phase 3C version-2 manifest's verified audio artifact, selected stream index and source timeline in microseconds, and requires the `speech_to_text` capability. Phase 4B remains unimplemented pending approval.

## Verification

| Suite | Result |
|---|---|
| `tests/ai` (credentials, destination, gateway) | 32/32 |
| `tests/api` + `tests/storage` regressions | 63/63 |
| `typecheck:server` | clean |
| `tsc -b` (frontend) | clean |
| `check-localization` | 791 keys, 0 errors, 1 pre-existing warning |
| `npm audit --omit=dev` | 0 vulnerabilities |

## Limitations

- Only the mock provider was executed end-to-end; no commercial provider account exists in this environment, so `openai_chat` and `openai_responses` are exercised against the mock's wire-compatible implementation, not against a live vendor.
- `gemini` and `elevenlabs` are catalogued as unimplemented and refuse at the adapter boundary.
- No billing ledger, no credits, no invoices. Cost figures are estimates derived from operator-configured prices.
- No automatic key rotation schedule: rotation is an operator action.
- Playwright browser coverage for the console is listed below; see the phase report for what was actually observed.

## Review stack

An isolated review environment proves the gateway against a real listening HTTP provider without any commercial account:

| Component | Address | Purpose |
|---|---|---|
| Review API | `127.0.0.1:3009` | Phase 4A build over `capdub_phase4a_review_test` |
| Review frontend | `127.0.0.1:5199` | `/tmp/capdub-phase4a-build` |
| Mock provider | `127.0.0.1:9010` | `npx tsx scripts/serve-mock-provider.ts 9010` |

The API must name that endpoint exactly: `AI_INTERNAL_ALLOWLIST=127.0.0.1:9010`. Without that entry the SSRF policy blocks loopback and the request fails as `AI_DESTINATION_BLOCKED` — which is the correct production behaviour.

```sh
ssh -N -L 5199:127.0.0.1:5199 -L 3009:127.0.0.1:3009 root@<host>
```

These are development fixtures. They are not production services, and the mock protocol never represents commercial output.

Phase 3C review (`:3008` frontend proxy, `:5198` web) and the public preview (`:5180`) remain separate and were not reconfigured.

## Phase 4B STT extension

STT protocols are separate from text-generation: `openai_transcriptions`, `openai_compatible_transcriptions`, `elevenlabs_transcriptions`, and test-only `mock_transcriptions`. Audio never goes to Chat Completions or Responses. Model declarations control formats, languages, duration/byte ceilings, timestamps, diarization and configured duration pricing. The asynchronous worker pins the admitted provider/model and obeys the kill switch; no unconsented routing fallback occurs. See `STT_PROVIDER_ADAPTERS.md` for official wire contracts and explicit capability limits.
