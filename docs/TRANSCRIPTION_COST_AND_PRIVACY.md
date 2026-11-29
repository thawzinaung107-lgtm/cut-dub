# Transcription cost and privacy

## Cost accounting boundary

Phase 4A's integer micro-USD accounting and usage records provide the accounting boundary; transcription adapters report provider usage only when the provider returns a supported duration/token value. Otherwise usage is explicitly `unavailable`, never treated as zero. A cost estimate is operator visibility, not an invoice. The transcription layer must record provider/model, request/chunk count, duration/usage source, outcome, retry/attempt metadata, and correlation/reference ids without storing the secret.

Audio duration can be billed more than once when overlapping chunks are sent, and provider-specific minimums, diarization, multi-channel processing, and optional features can change cost. Estimates must therefore include the actual dispatched chunk/request count and provider-reported usage where available. No rate, invoice, commercial account, or production spend is claimed by this document.

## Privacy and ownership

Source and derived media remain private storage objects. A transcription request is authorized through the owner/project/source relationship and the verified Phase 3C manifest; a client cannot select an arbitrary object key or bypass a deleted/unlinked relationship. Only the selected bounded audio bytes are sent to the configured provider. Credentials are encrypted/masked by the existing AI provider layer and are never returned in DTOs, logs, exports, transcript text, or audit payloads.

Provider destinations are checked by the existing SSRF/destination policy; redirects are rejected and response bodies are bounded. Abort, timeout, malformed response, and ambiguous provider outcome are explicit states. Temporary signed URLs are bearer credentials: use only for an authorized safe preview, keep them short-lived, and never store them in drafts, analytics, or logs.

Transcript revisions preserve provenance and original recovery. Manual edits are attributable to the authenticated owner and do not rewrite provider output in place. Export endpoints select an authorized revision and produce UTF-8 output; retention/deletion behavior must follow the application's reference-safe media lifecycle rather than silently deleting shared artifacts.

## Provider-specific caveat

OpenAI and ElevenLabs publish different input, timestamp, retention, and account controls. Official docs describe capabilities and options, not this application's privacy guarantee. Operators must review provider terms, region/account settings, enterprise retention controls, and data-processing requirements before enabling a real provider. This branch contains no evidence of a commercial call or a zero-retention configuration.

## Pending verification and policy

Pending items include privacy review of every request/log path, redaction requirements, provider data-processing approval, cost reconciliation against provider invoices, retention/deletion tests, and production secret/configuration review. No claim of zero vulnerabilities, regulatory compliance, or production privacy posture is made.
