# Phase 2A Report - Backend and Authentication Foundation

## Status

Phase 2A implementation and verification are complete. Phase 2B is explicitly out of scope.

- Phase 1 source checkpoint: `5ee68f6`.
- Phase 1 audit documentation commit: `bfd5776`.
- Feature branch: `feat/phase-2a-auth-foundation`.
- Phase 2A implementation commit: `98353b596e536d42054e1d97dc7acb71094472c6`.

## Architecture decisions

- Keep the current Vite React app and existing `src/` structure.
- Add a sibling Fastify API under `server/`, Drizzle schema/client/migration runner under `db/`, and versioned SQL under `migrations/`.
- PostgreSQL stores users, profiles, roles, sessions, one-time tokens, preferences, and audit records only.
- Argon2id hashes passwords. Opaque session/verification/reset tokens are 256-bit random values; HMAC-SHA-256 digests keyed by `SESSION_SECRET` are persisted.
- SameSite HTTP-only session cookie and double-submit CSRF token for authenticated mutations.
- Local file mail capture is explicit; production requires SMTP and secure cookies.
- Admin role elevation is a local CLI operation; no HTTP elevation endpoint exists.
- No billing, project persistence, media processing, Redis/BullMQ, FFmpeg, Remotion rendering, AI providers, or payment integration.

## Host preflight (before implementation)

- CPU: 4 vCPUs, AMD EPYC.
- Memory: 7.8 GiB total, approximately 6.3 GiB available.
- Disk: 96 GiB filesystem, 78 GiB free.
- Node: v22.23.4; npm 10.9.9.
- PostgreSQL host service/client: absent/inactive.
- Podman: absent.
- Docker Engine: 29.1.3; containerd running.
- Existing listeners included preview :5180, Caddy :80/:443, other unrelated :8090/:8091, SSH :22.
- Selected isolated ports: PostgreSQL bound to `127.0.0.1:5433`, API on `127.0.0.1:3001`, dev Vite on `127.0.0.1:5173`.
- Existing preview and unrelated services were not intentionally restarted or reconfigured.

## Database status

- Schema tables: users, user_profiles, roles, user_roles, sessions, email_verification_tokens, password_reset_tokens, user_preferences, audit_events.
- Migration file: `migrations/0000_initial_auth.sql`.
- Migration status: applied to the isolated local PostgreSQL 17 database; role seed command completed.
- Database port is loopback-only; no public database port is open.

## API surface

`POST /api/v1/auth/register`, `GET /api/v1/auth/verify-email`, `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`, `POST /api/v1/auth/forgot-password`, `POST /api/v1/auth/reset-password`, `PATCH /api/v1/auth/profile`, `GET /api/v1/admin/access`, `GET /api/v1/super-admin/access`, `GET /health/live`, and `GET /health/ready`.

## Test results

- Migration and role seed: passed against isolated PostgreSQL 17.
- Backend TypeScript check: passed.
- API integration suite: 5 tests passed. Covers registration, duplicate normalized email, verification, generic credential failures, login/logout, session persistence, expiration/revocation, reset, CSRF, rate limits, and User/Admin/Super Admin boundaries.
- Frontend production build: passed.
- Browser E2E: desktop registration, verification-link consumption, login, reload persistence, profile update, and logout passed. Mobile profile at 390x844 had no horizontal overflow.
- Production dependency audit: zero vulnerabilities. Full audit retains four moderate development-tool advisories in the transitive Drizzle Kit/esbuild-kit chain; no forced downgrade was applied.
- Resources after verification: 5.8 GiB available RAM, 77 GiB free disk. Phase 2A listeners are API `127.0.0.1:3001`, Vite dev `127.0.0.1:5173`, isolated PostgreSQL `127.0.0.1:5433`; existing preview `0.0.0.0:5180` remains active.
- Browser emitted cancelled Padauk font fetches during navigation but no application JavaScript errors. Repeat font/network-idle visual QA before production.

## Final sign-off checklist

- [x] Branch/commit hashes recorded after final commit.
- [x] Migration status and role seed verified.
- [x] Registration, duplicate email, verification, login/logout, reset, expiration/revocation, CSRF, rate limiting, and role boundaries pass.
- [x] Refresh preserves the database-backed session.
- [x] Desktop and mobile browser checks pass for auth/profile lifecycle.
- [x] Production config refuses insecure cookies and non-SMTP mail transport.
- [x] Production dependency audit and frontend/backend builds pass.
- [x] VPS resource usage after test run recorded.
- [x] Rollback instructions and known limitations documented.
- [x] User approval required before Phase 2B.

