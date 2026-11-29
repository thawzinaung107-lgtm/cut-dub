# Audio chunking and PCM slicing

## Contract

`server/transcription/chunking.ts` uses integer microseconds for every source and request boundary. The default target is five minutes (`300,000,000` µs) with a 1.5-second overlap guard band; overlap is bounded by `MAX_OVERLAP_US` and by provider constraints. The owned partition is gap-free and contiguous, and only the *request* ranges overlap: every source instant belongs to exactly one chunk.

The planner accepts source duration/start, source size or audio format, target/max duration, provider byte/duration limits, and a checksum seed. Bytes-per-second is derived from source size, explicit bytes-per-second, bitrate, PCM sample rate/channels/bits, or a conservative default. A request is rejected when provider limits cannot accommodate even one safe chunk. Source duration and chunk count are bounded.

Each chunk carries a deterministic id/checksum, index/ordinal, owned `chunkStartUs`/`chunkEndUs`, request range, overlap-before/after, source-relative offsets, request duration, and estimated bytes. Replanning the same inputs produces the same ranges and identities; a changed seed deliberately changes identity without changing timeline math.

## How a chunk becomes bytes

The Phase 3C `audio_extract` stage publishes exactly one canonical artifact per source: 16 kHz mono signed 16-bit PCM in a RIFF/WAVE container. It re-probes the output and rejects anything that is not `pcm_s16le`, 16 kHz, mono (`server/processing/engine.ts`). That guarantee is what makes slicing cheap:

- `server/transcription/audio.ts` parses the `fmt ` / `data` chunks and refuses any other layout. It does not resample, remux or transcode: an unexpected container is a capability failure (`AI_REQUEST_INVALID`), not something to convert.
- A chunk's request span maps to a byte range of the PCM payload at 32,000 bytes per second, aligned down to a 2-byte frame. Frame alignment means the timestamps the worker reports describe the audio it actually sent, not the idealised span.
- Only two reads happen per chunk: a ≤4 KiB header probe and the slice itself. The full artifact and the original movie are never read for a chunk.
- The slice is wrapped in a fresh 44-byte WAVE header so the provider receives a complete container, not a bare PCM blob.
- `artifactStartUs` comes from the validated run's source timeline, preserving a non-zero audio-stream start.

FFmpeg is therefore used for *media preparation* (Phase 3C `audio_extract`), not for chunking. Format conversion is only performed when a provider cannot accept the canonical artifact at all, in which case planning fails with `TRANSCRIPT_FORMAT_UNSUPPORTED` rather than silently re-encoding every chunk.

## Provider limits

The planner does not assume that every provider accepts the same formats or file size. Provider byte and duration ceilings are inputs from the routed model row, enforced twice: at planning time and again immediately before the request, because a model can be reconfigured between admission and execution. OpenAI's documented 25 MB per-file transcription limit and ElevenLabs' account-dependent envelope are configuration values, never global constants. A chunk that cannot fit a provider ceiling is refused before any audio byte is read.

## Timestamp mapping

Provider seconds are relative to the slice. The worker converts them once, in `mapSegments`:

```
sourceUs = sliceStartUs + round(providerSeconds × 1,000,000)
```

where `sliceStartUs` is the *frame-aligned* start actually sent. Segments are then bounded by `[sliceStartUs, sliceEndUs]`, so a provider cannot place text on audio it never received. No timestamp is synthesized for an absent provider value, and word timestamps are kept only when they carry real provider start/end values inside the kept span.

## Cross-chunk merge

Chunks are transcribed independently, so `server/transcription/merge.ts` decides ownership once, at the end of the run:

- Midpoint ownership removes a boundary copy only when the owning neighbour actually supplied a matching segment. Otherwise the available dialogue is retained and marked uncertain; a missing neighbour cannot silently erase it.
- Each kept segment is clamped to the chunk's **request** span.
- Copies are collapsed only when the text matches and the boundaries agree within an explicit tolerance, or the provider returned the same segment id twice. Legitimate repeated dialogue at a different time survives; an ambiguous same-text overlap is preserved and flagged `uncertainBoundary`.
- Chunks with no usable segments produce `completed_with_warnings`. A successful empty provider transcript remains a readable empty transcript with warnings, not a failed transport request.
- Nothing rewrites, translates or invents dialogue. Ordering is deterministic for the same input.

Merging runs inside the same fenced transaction that commits the last chunk, so a run never reports `completed` before its transcript is readable.

## Measured local behaviour

Corrected measurements use an awaited 30-second synthetic PCM fixture and a five-second slice. The run took 6.35 seconds on Linux x64, Node 22.23.4, four visible CPUs.

| Operation | Median |
|---|---:|
| Plan 90-minute metadata, 19 chunks | 0.35 ms |
| Await five-second slice and WAVE reconstruction | 1.80 ms |
| Merge exactly 1,000 segments | 6.85 ms |
| Merge exactly 5,000 segments | 31.64 ms |
| Merge 600 chunks with real boundary copies | 6.48 ms |

The earlier 0.01 ms slicing number measured promise initiation and is withdrawn. Full methodology, byte counts and p95 observations are in `TRANSCRIPTION_BENCHMARKS.md`. These are local synthetic measurements, not commercial transcription latency or accuracy.

## Operational bounds

Bounded: source duration, maximum chunk count, per-request bytes and duration, response bytes, and worker concurrency (1 external request in flight). Temporary files never accumulate because slicing produces its bytes in memory within the per-request ceiling.

## Still pending

Real provider latency and cost, chunk-boundary accuracy on real speech, silence-only and corrupted-audio fixtures against a commercial provider, and long-audio runs against a live account. The defaults (300 s target, 1.5 s overlap, one concurrent request) are provisional development settings validated against planner contracts and mock fixtures only.
