# Project memory

## Product intent & audience

- App is a transcription/translation workspace: users create projects (multiple types), run transcription jobs, review/edit subtitles with word-level timing highlights, and see cost estimates before starting jobs.
- Deployment target may sit behind a reverse proxy (proxy-awareness added via `TRUST_PROXY`).

## Brand personality & voice

- No explicit brand voice established. Inferred: pragmatic, precise, technical (error messages and settings documented plainly).

## Visual design & UX direction

- Framework: Vite + React.
- UX patterns observed in code:
  - "Estimate before you start" flow for transcription jobs (cost/provider approval step); estimate screen must validate inputs (e.g., supported language) before user commits.
  - Workspace screen passes language to estimate; deep-link path is preserved across sign-in.
  - Video editor has a timeline UI with zoom slider — currently a placeholder (non-functional zoom, no real clips shown).
  - Client throttles repeated activity-logging writes (e.g., "opened") on component remounts.
- No committed color/typography system captured yet.

## Decisions, constraints & rationale

- Pending-create requests must only be reused when the selected project type matches; otherwise a failed create silently creates the wrong project type.
- Transcription run list uses a single batched query per page (fixed N+1 per-run chunk query).
- Estimate/start flow validates language up front; start button no longer fails after estimate approval.
- `TRUST_PROXY` config setting (env) added; when true, rate limiting keys on real client IP behind proxies, else per-visitor.
- Editing a segment's text/timing clears stale word-level timing data to avoid misaligned word highlights.
- Idempotency layer intentionally replays cached error responses — tested contract, left as-is.
- "Opened" activity row is an asserted test contract; kept server-side, throttled client-side instead.
- API tests require a `DATABASE_URL` test database; cannot run in this environment (pre-existing limitation). Frontend build and server typecheck pass.

## Open questions & assumptions

- Video editor timeline is placeholder work — is a real clip-rendering timeline the next major feature?
- Is `TRUST_PROXY` documented/discovered correctly for the intended deployment environment?
- No test DB configured in this environment — how should CI provide `DATABASE_URL` for API tests?
- Design system (colors, typography) not yet captured; needs a future pass.