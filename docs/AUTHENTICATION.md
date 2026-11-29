# Authentication

## Flow and security properties

- Registration normalizes email to lowercase, hashes passwords with Argon2id, assigns the `user` role, creates a profile/preferences row, stores a SHA-256 hash of a random 256-bit verification token, and sends a verification email through the configured mail transport.
- Verification tokens expire after `VERIFY_TOKEN_TTL_HOURS`, are single-use, and are never stored in plaintext.
- Login requires a verified, enabled account. It generates a 256-bit opaque session token and CSRF token. Only the SHA-256 session hash is stored in PostgreSQL.
- `capdub_session` is HTTP-only, SameSite=Lax, path `/`, and expires with the session record. `capdub_csrf` is readable by the same-origin client and must match the `X-CSRF-Token` header on state-changing authenticated requests.
- Production requires `COOKIE_SECURE=true`; local HTTP development may use `COOKIE_SECURE=false` only on loopback.
- Logout revokes the database session and clears both cookies. Password reset revokes all active sessions for the account.
- Forgot-password always returns the same generic status, whether or not an account exists.
- Session expiry is configured with `SESSION_TTL_HOURS`; the database lookup rejects expired and revoked sessions on every authenticated request.

## Roles

- `user`: ordinary authenticated account.
- `admin`: privileged operations granted by an operator.
- `super_admin`: top-level operator role.

Role checks run server-side through `requireRole`. Public registration can only create the `user` role. The checked-in bootstrap is a local CLI command; no HTTP role-elevation endpoint exists.

## API endpoints

| Method | Path | Auth/CSRF | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Public, rate limited | Create unverified account and send verification email |
| GET | `/api/v1/auth/verify-email?token=...` | Public, one-time token | Verify an email address |
| POST | `/api/v1/auth/login` | Public, rate limited | Create persistent cookie session |
| POST | `/api/v1/auth/logout` | Session + CSRF | Revoke current session |
| GET | `/api/v1/auth/me` | Session | Return current user/profile/preferences/roles |
| POST | `/api/v1/auth/forgot-password` | Public, rate limited | Request generic password reset response |
| POST | `/api/v1/auth/reset-password` | Public, one-time token, rate limited | Set new password and revoke existing sessions |
| PATCH | `/api/v1/auth/profile` | Session + CSRF | Update display name and locale |
| GET | `/api/v1/admin/access` | Admin or Super Admin | Example server role boundary probe |
| GET | `/api/v1/super-admin/access` | Super Admin | Example top-level role boundary probe |
| GET | `/health/live` | Public | Process liveness |
| GET | `/health/ready` | Public | Database readiness |

All authentication errors use generic stable codes; no password, token, password hash, or session token appears in responses or audit metadata.

## Email transports

`MAIL_TRANSPORT=file` writes messages into `var/mail/` for local development and E2E tests. This is an explicit capture transport, not delivery. `MAIL_TRANSPORT=smtp` requires SMTP host/port and sends through Nodemailer. Production startup refuses file transport and missing SMTP configuration.

## Local administrator bootstrap

1. Register an account and verify it using the captured development email.
2. Confirm an operator controls the local machine and database credentials.
3. Run `npm run admin:bootstrap -- user@example.com` with `DATABASE_URL` set to the intended environment.
4. Confirm the output identifies the selected account and restrict database access afterward.

Do not bootstrap a production Super Admin from a public HTTP request. Keep the database URL and any operational credentials in the secret manager or an ignored `.env` file.
