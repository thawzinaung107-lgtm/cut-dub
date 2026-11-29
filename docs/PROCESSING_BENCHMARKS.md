# Phase 3B processing benchmarks

**Observed bounded development fixture, not a capacity benchmark.** A generated 320×180, 24 fps, three-second MP4 with AAC audio (330,453 bytes) was processed by the non-root Phase 3B review worker using the private `capdub_phase3b_review_test` database/bucket/queue, 4-vCPU / 7,941-MiB host, FFmpeg 6.1.1 and single-worker policy. Seven jobs (including probe) completed; six generation job metrics below. These sequential measurements include API scheduling/polling, storage transfer, FFmpeg and result retrieval; 500-ms sampling can miss short subprocess peaks. Source and generated objects were never customer media.

| Operation | Wall time | Output bytes | Count | Sampled temp peak | Notes |
|---|---:|---:|---:|---:|---|
| Scene detection | 1.33 s | 0 | 1 scene | 330,453 B | No cut in continuous test pattern |
| Scene-aware JPEGs | 3.43 s | 67,503 | 3 frames | 397,956 B | One scene; three actual JPEG objects |
| Thumbnail | 3.35 s | 21,972 | 1 | 330,453 B | Single generated JPEG |
| PCM audio | 2.43 s | 96,674 | 1 audio | 427,127 B | 16 kHz mono WAV |
| Waveform | 2.46 s | 0 | embedded peaks | 330,453 B | Computed from real decoded audio |
| H.264/AAC proxy | 4.39 s | 445,528 | 1 proxy | 775,981 B | Source 330,453 B; proxy larger (1.35×) on this small fixture |

Measurements: single generated fixture, worker RSS sampled around 68,432–68,472 KiB; worker CPU deltas were 0–0.03 s per job and waited child deltas 0 at sampling boundaries—**not** credible FFmpeg peak CPU measurements. Every job finished with zero temporary bytes. The six generated jobs produced 631,677 object bytes; an independently queried account after two sets of runs showed 12 ready objects totaling 1,263,354 bytes and `reserved_bytes=0`, with used bytes equal to the source plus those objects. API `/health/ready` samples included HTTP 429 from the unchanged global rate limiter during sequential polling; proxy-only samples returned HTTP 200 with max 16.1 ms. Do not claim sustained responsiveness. To reproduce one bounded job, set `MEASURE_TYPE` to an allowlisted type and run `node scripts/measure-phase3b.mjs LOOPBACK_API PROJECT_UUID ASSET_UUID WORKER_PID GENERATED_FIXTURE OUTPUT_JSON` with a private test session and workspace; no production rate limit is weakened.
