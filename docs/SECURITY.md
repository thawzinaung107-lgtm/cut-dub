# Cap & Dub Security Plan

## Current audit

The initial prototype limitations are historical context. Phases 2A–2D supply authentication, owner-private projects and private uploads. Approved Phase 3A adds owner-private durable media_probe jobs and a restricted non-root FFprobe worker. No malware scanner, AI provider, media transcode/render or payment integration is claimed.

## Phase 2A controls implemented

- Passwords use Argon2id.
- Session, verification, and reset tokens are generated from 32 random bytes; only HMAC-SHA-256 digests keyed by `SESSION_SECRET` are stored.
- Session cookies are HTTP-only, SameSite=Lax, path-scoped, and expire with the database session. Production rejects `COOKIE_SECURE=false`.
- Authenticated mutation routes require a double-submit CSRF cookie/header pair.
- Registration/login/reset routes are rate limited; request payloads are Zod validated.
- Login failures use one generic response; forgot-password responses do not disclose account existence.
- Production refuses local file mail capture; SMTP is required.
- Role elevation is performed by a local CLI with database access; there is no role-elevation HTTP endpoint.
- PostgreSQL development binding is loopback-only.

## Remaining Phase 2A security limitations

- No production TLS deployment or SMTP provider was configured.
- Origin/Referer validation is not implemented in addition to the CSRF token check; deployment must keep the UI/API same-site and configure CORS narrowly.
- No CAPTCHA, breached-password screening, account lock policy, or formal data-retention policy is implemented.
- Development file mail capture contains raw one-time links and must remain local, ignored, and excluded from backups/log collection.
- `npm audit` reports moderate vulnerabilities in transitive development-only Drizzle Kit/esbuild-kit packages; production-only audit is clean. Do not use `npm audit fix --force` because the suggested change downgrades migration tooling across a breaking version boundary.

## Phase 2B controls

- Owner identity is session-derived. Every project, draft and revision query/mutation scopes by owner. Admin/Super Admin cannot bypass privacy; foreign/nonexistent ids share a 404 response.
- Authenticated mutation routes reuse session+CSRF guards and add strict Zod contracts, UUID validation, 1 MiB body limits and expected revisions. Unknown owner fields are rejected.
- Row locks and database transactions protect atomic metadata/settings/draft/revision/activity writes. User-scoped advisory locks plus request fingerprints prevent duplicate create/duplicate/save operations on retry.
- Local recovery keys contain user+project identity, are offered only after an authorized server load, and store no password/token/file bytes. Recovery is not encrypted against a same-browser operator; sensitive media must never enter it. Seven-day lazy expiry and explicit discard are documented.
- Test suites refuse non-test database names. Browser fixtures use reserved `.test` accounts and local mail capture; no customer data or real email delivery is used.
- Project errors sanitize internal SQL details. Existing authentication middleware and production cookie/SMTP requirements remain active.
- Revisions retain latest 30 snapshots. Activity and replay retention/deletion requires a separately approved policy; no destructive cleanup service is introduced.

## Phase 2D storage controls

Session-derived ownership and CSRF cover every media mutation; projects, assets, sessions and parts are independently checked. Atomic per-owner reservations enforce configurable quotas and active-session limits. Storage credentials stay server-side; exact-origin CORS and private buckets do not replace authorization. The local storage service is loopback-only with no public console.

Direct signed uploads target opaque staging keys, bind checksum/length and expire quickly. Completion verifies size, streams MD5, checks permitted signatures and promotes an ETag-pinned object into a final key that never receives browser-write URLs. Final preview uses trusted MIME on a separate storage origin. Uploaded HTML/SVG/executables are not allowed. Containers may still be malicious or unplayable; pending_validation explicitly does not mean scanning/probing occurred.

Presigned expiry does not terminate a request already in flight. Single-upload cancellation after signing remains quarantined/charged until separately approved safe cleanup. Shared project/history references protect against accidental data loss; soft deletion never silently purges storage. Logs must not include signed queries or SDK credential-bearing request details. See STORAGE_SECURITY for threat boundaries and MEDIA_STORAGE for proposed-only retention. Production R2 is not verified by local S3 tests.

## Phase 3A processing controls

See PROCESSING_SECURITY for the exact trust boundaries and residual risks. API creation/retrieval/results/cancel/retry enforce session ownership and CSRF, without privileged-role privacy bypass. Workers re-resolve authorized immutable sources from database IDs; payloads never select URLs, paths, executables or arguments. Streaming retrieval pins ETag/bytes/checksum and propagates deadline cancellation. Non-root systemd isolation plus private bubblewrap filesystem/network namespaces, fixed demuxer/protocol policy, sanitized bounded output, process-group kill/reaping and resource ceilings contain hostile media work. Fenced database attempts/outbox/reconciliation guard duplicate writes and crash recovery. This is not complete malware scanning, full decoding, verified exploit resistance, production IAM or production deployment.



## Threat model

Protect user identity, project metadata, raw video, derived audio/captions, generated scripts, provider credentials, credit balances, payment events, and exported videos. Primary threats are cross-workspace access, malicious media, SSRF through media URLs, command injection into FFmpeg or provider tools, credential leakage, abusive AI usage, replayed webhooks, insecure downloads, and denial of service through large or concurrent jobs.

## Identity and authorization

- Use an OIDC-compatible identity adapter with short-lived access tokens and secure refresh handling.
- Enforce workspace membership and role permissions in the API on every object access.
- Roles should start with owner, admin, editor, and viewer; keep permission checks capability-based.
- Never trust workspace or project IDs supplied by the browser without an ownership query.
- Log sensitive admin actions and permission changes with actor, target, result, and correlation ID.
- Use CSRF protection where cookie-authenticated browser requests are used; validate CORS explicitly.

## Upload and media controls

- Issue short-lived signed multipart URLs only after quota and authorization checks.
- Validate extension, detected MIME type, file size, checksum, duration, dimensions, stream count, and codec server-side.
- Quarantine uploads until malware scanning and media probing complete.
- Use isolated worker containers with read-only base images, non-root users, CPU/memory/time limits, no broad network access, and temporary workspaces.
- Pass FFmpeg arguments as structured values from validated metadata. Never interpolate user strings into shell commands.
- Do not fetch arbitrary user-provided URLs from workers. If URL ingestion is later required, use an allowlisted fetcher with SSRF protections.
- Keep raw and derived objects private and use opaque storage keys.

## Secrets and providers

- Store credentials in the deployment secret manager, never in source, client bundles, logs, or job payloads.
- Provider adapters receive secrets through server-side configuration and expose normalized interfaces to core logic.
- Separate staging and production credentials, projects, buckets, and payment webhooks.
- Redact authorization headers, provider keys, signed URLs, prompts containing user data, and raw media paths from logs.
- Rotate provider credentials and document emergency revocation.

## API and browser security

- Validate every request with shared schemas and reject unknown fields where appropriate.
- Apply rate limits by user, workspace, IP, upload session, provider, and job type.
- Use TLS, secure headers, strict content security policy, and controlled framing policy.
- Protect against mass assignment by mapping request DTOs to allowed domain fields.
- Return stable safe error codes; do not expose stack traces, provider raw errors, filesystem paths, or SQL details.
- Use idempotency keys for job creation, upload completion, credits, and payment webhooks.
- Make signed download URLs short-lived, scoped, and revocable through artifact state.

## Data protection and retention

- Classify raw media, transcripts, scripts, voice outputs, and billing data separately.
- Encrypt data in transit and at rest using managed keys where available.
- Define retention defaults before launch, including temporary worker files, failed artifacts, quarantined media, exports, and deleted workspaces.
- Provide workspace deletion and export workflows that cover database rows and object-storage prefixes.
- Avoid sending raw media or personal data to an AI provider unless the user-facing policy and provider terms allow it.
- Record provider/model/version metadata for audit and quality investigation without retaining more content than necessary.

## Billing and abuse

- Treat the credits ledger as the source of truth. UI balances are derived.
- Reserve credits before expensive work, consume on confirmed usage, release on safe failure, and record refunds explicitly.
- Verify payment webhook signatures, timestamps, event IDs, and replay state.
- Apply plan quotas, concurrency limits, duration limits, and anomaly detection.
- Prevent duplicate work and double charges through idempotent job keys and provider request IDs.

## Observability and incident response

- Emit structured audit events for auth, access denial, upload state, job state, downloads, credits, and admin actions.
- Propagate a correlation ID from browser request through API, queue, worker, provider, and render manifest.
- Alert on repeated authorization failures, malware detections, unusual download volume, queue growth, render failures, provider error spikes, and credit anomalies.
- Maintain runbooks for credential revocation, bucket exposure, compromised worker, payment replay, database restore, and user data deletion.
- Test backups and recovery before production launch.

## Security acceptance criteria

- Cross-workspace read/write and download tests fail closed.
- No permanent object-storage credential reaches the browser.
- Malicious, unsupported, oversized, and malformed media are rejected or quarantined.
- Worker containers cannot access unrelated storage prefixes or arbitrary network destinations.
- Secrets are absent from repository history, client bundles, logs, and error responses.
- Payment and job retries are idempotent.
- Retention and deletion policies are implemented and verified with an isolated test workspace.
- Dependency, secret, and container scans run in CI before release.

## Phase 4B external-audio boundary

Explicit transcription consent names the provider shown by the estimate. Execution pins that provider/model rather than reading a newly changed route. Only authorized, ETag-pinned PCM slices are sent; private video playback uses short-lived signed URLs. Budget reservations include in-flight amounts and settle under the shared transcription lock. Post-send timeout/cancellation cannot release a potentially billed reservation or trigger an automatic second call. No raw transcript/audio/provider body or credential is placed in logs. Commercial accuracy, account retention policies and production isolation remain operator-verification work; see `TRANSCRIPTION_COST_AND_PRIVACY.md`.
