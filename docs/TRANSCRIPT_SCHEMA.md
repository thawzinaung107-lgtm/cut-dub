# Transcript schema

## Canonical representation

Transcript persistence is versioned and immutable by revision. A run may progress through `queued`, `preparing_audio`, `transcribing`, `merging`, `validating`, `completed`, `completed_with_warnings`, `failed`, `cancelling`, `cancelled`, or `outcome_unknown`. Chunks and provider attempts have their own state and error/provenance fields; a chunk completion is not itself a final transcript version.

A transcript segment has an id, integer-microsecond `startUs`/`endUs`, text, optional words and speaker/confidence metadata, chunk provenance, and an uncertainty flag for clipped or ambiguous boundaries. Words carry their own integer-microsecond interval and text. All intervals are non-negative, finite safe integers with end greater than start. Segment and word timestamps are never inferred from text.

Provenance distinguishes provider output, derived/normalized output, and manual edits. Original/provider-derived revisions remain recoverable when a user edits text or times. Optimistic edits must include the selected version/segment revision so a stale editor cannot overwrite a newer revision.

## Manifest v1 and pagination

The transcript manifest identifies schema version, run/source/manifest provenance, selected revision, language, duration, segment count, completion/warning state, and integrity/version metadata. It is deterministic for the same selected revision and does not contain credentials, object keys, signed URLs, or provider request bodies. Segment retrieval is paginated and supports an explicit time-overlap query; overlap selection uses half-open timeline semantics and does not mutate stored rows.

Exports select one revision, order segments by timeline, and preserve UTF-8 text. SRT, WebVTT, plain text, and JSON are separate deterministic formats; JSON includes its schema version. SRT/VTT formatting clamps negative values and handles cue ordering without claiming subtitle accuracy.

## Validation and lifecycle

The merge validator checks source bounds, ordering, positive intervals, word containment where required, duplicate/overlap policy, and version references. An incomplete or warning-bearing run is not silently reported as completed. Duplicate execution is protected by run/chunk idempotency and unique attempt/version identities. Retry keeps committed data and only reopens eligible failed work.

Ownership is derived from the authenticated user through project/source/media relationships. Reads, edits, versions, and exports require that relationship to remain authorized; soft deletion or unlinking must deny new access without casually erasing retained audit/artifact data. The database migration is additive and rollback is by application version using `rollback/phase-4a-before-4b`.

## Pending evidence

Schema unit tests, migration application, API pagination/edit conflicts, idempotency races, export fixtures, and browser review are pending integration verification. This document does not claim a full test suite, production retention policy, provider accuracy, or zero vulnerabilities.
