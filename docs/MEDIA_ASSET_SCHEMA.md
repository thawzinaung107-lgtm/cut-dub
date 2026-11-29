# Media asset schema — Phase 2D

Media persistence is additive to authentication and schema-version-1 projects. SQL migration details and executed database targets are recorded in [PHASE_2D_REPORT.md](PHASE_2D_REPORT.md).

## Domain records

| Record | Purpose and invariants |
|---|---|
| Media asset | UUID, owner, original/display filenames, declared/verified MIME, expected bytes, checksum, upload and validation status, media kind, nullable probe metadata, UTC timestamps and deletion state. Object keys are server-only. |
| Upload session | UUID owner/asset/project relationship, single/multipart mode, provider upload identity, expiry, part geometry, request replay identity, staging identity, signing and cleanup/accounting state. |
| Upload part | Session and validated part number, expected size, fixed checksum, provider ETag and acknowledged state. No arbitrary part/key access. |
| Project-media relationship | Project and asset UUIDs; owner authorization checked transactionally. Duplicate projects share immutable media rather than copy/delete bytes. |
| Storage usage | Per-user used/reserved bytes and active-session accounting; row-serialized quota reservations. Soft tombstones/quarantine remain charged. |
| Media activity | Actor, asset/session/project references, event and UTC time; no credentials, signed query strings or raw file bytes. |

## Asset values

- Media kind: video, audio or image.
- Transfer status: pending, uploading, complete, aborted or rejected.
- Validation: pending, pending_validation or rejected. Pending_validation means basic permitted signature and integrity accepted, not malware scanning/full codec inspection.
- Width, height, duration and codec metadata are nullable. Client declarations never become verified probe metadata.
- Original names are bounded metadata; sanitized display names are not paths. CR/LF, separators and unsafe controls cannot enter download headers or object keys.
- Checksums are integrity evidence, not ownership evidence or content deduplication authorization. Multipart ETag is not a whole-file MD5.

Phase 3A writes verified FFprobe dimensions/duration and `codecMetadata.probe` only after a fenced successful job. Existing `pending_validation` transfer semantics stay compatible and do not claim malware scanning. Missing probe values stay null; video without reliable duration cannot pass the processing duration policy. Processing failure/cancel does not erase uploaded media or project source references. Durable processing records live in separate additive tables documented in DATABASE_SCHEMA and JOB_QUEUE_ARCHITECTURE.


## Project-state compatibility

`schemaVersion: 1` remains supported. Wizard state gains optional nullable `sourceAssetId` and an uploaded source-state value; existing `local_pending_upload` documents load unchanged. An uploaded state requires a linked complete owner asset at the server mutation boundary. A legacy filename or UUID-shaped untrusted input is not an upload receipt.

Source IDs are validated for saves and revision restoration. Duplication copies authorized relationships atomically with its project snapshot. Existing preparatory timeline clip references remain non-rendered data; this phase does not reinterpret them as authorized playable media.

## Referential deletion

Project archive/trash are reversible and retain media relationships. Removing a relationship must not strand the current source or a retained revision. Deletion requests reject still-referenced assets; accepted requests soft-tombstone unreferenced owner assets. No cascading project delete physically erases a shared object. Logical usage is released only after a separately approved physical cleanup/reconciliation confirms safe removal, not on a UI card disappearing.
