# Real media probing — Phase 3A

`media_probe` is the only implemented processing type. The standalone worker downloads an authorized immutable original from private storage, verifies pinned ETag, exact bytes and stored checksum, runs system FFprobe inside a private bubblewrap sandbox, validates bounded JSON and transactionally updates `media_assets` width/height/duration/codec metadata.

## Verified metadata contract

`codecMetadata.probe` and processing results contain container format, observed byte size, nullable duration, first video/audio codec, dimensions, frame rate, bitrate, audio sample rate/channel count and rotation, plus a stream array. Each stream retains its index, type, codec, duration, dimensions, numeric frame rate, original average/real rational frame rates, bitrate, audio properties and rotation. Multiple audio tracks are retained, not collapsed into a claim that there is only one stream.

Missing fields stay null. No zero duration, invented bitrate, assumed 30 fps or client-declared duration fills a missing value. Variable-frame-rate media retains the distinct FFprobe rational values; this is not a per-frame timing analysis or normalization. Display-matrix rotation takes precedence over rotation tags. Stored dimensions describe coded pixels, not a secretly rotated/resampled output.

The provisional video limit is 120 minutes. A video with no verifiable duration cannot be certified within that bound and fails with an explicit unknown-duration code; an audio-only source may retain null duration. Container-derived duration is an inspection result, not proof every frame decodes. Corrupt/unrecognized input, unsupported stream codecs, excess duration, malformed/oversized probe JSON, timeouts, unavailable storage and resource pressure produce stable sanitized codes rather than raw FFprobe stderr.

## Input and command restrictions

Executable paths are fixed server code, not API input. Only trusted subprocess argument arrays are used. Probe receives `/input`, a read-only bind of the current isolated workspace's single source. Demuxers are allowlisted and protocols restricted to `file`; playlist/concat/network formats are not enabled. The subprocess has a private network namespace and cannot see credentials, project source, object-storage configuration, host home or arbitrary workspace files. FFmpeg is installed for the processing foundation but does not normalize, extract, thumbnail, transcode or render media in Phase 3A.

Output is bounded before JSON parse; stream count and metadata types are validated. Both stdout and discarded stderr count toward the output ceiling. A total deadline covers storage transfer and probe; cancellation propagates into S3 streaming and safe process-group termination. Success, failure and cancellation remove the attempt directory in `finally`; startup handles crash leftovers.

## Scope of validation

Transfer acceptance (`pending_validation`) remains backward compatible with Phase 2D. A successful probe adds actual verified metadata; it does not claim malware scanning, full decoding, codec playability in every browser, complete decoder exploit prevention or production safety certification. A failed probe does not erase uploaded objects or rewrite project drafts. Native original previews remain independent; no proxy output is generated.

## Reproduction

Use generated fixtures and an isolated `_test` database/private `-test` bucket/queue namespace. Run committed `tests/processing` as the non-root worker identity. API ownership and malformed-body tests are in `tests/api/processing.test.ts`; browser localization/status flows are in `tests/e2e/processing.spec.ts`. Actual fixture outputs, commands, measurements and limitations are recorded in PHASE_3A_REPORT, not inferred from this design contract.
