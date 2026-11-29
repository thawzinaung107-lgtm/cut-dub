# Pipeline benchmarks — Phase 3C

> **Status: in progress.** This document is completed only with values observed in this phase. No figure here may be extrapolated into a production capacity claim.

## Method

| Aspect | Configuration |
|---|---|
| Host | 4 vCPU, 7,941 MiB RAM, no swap, 69 GiB free disk at preflight |
| Worker | single non-root `capdub-media` process, systemd cgroup MemoryHigh 1.5 GiB / MemoryMax 2 GiB / CPUQuota 150% / TasksMax 64 |
| Concurrency | one processing job at a time (unchanged Phase 3A policy) |
| Storage | private loopback RustFS bucket `capdub-phase3c-review-test` |
| Queue | dedicated prefix `capdub-phase3c-review-test` on loopback Redis 7.4.12 |
| FFmpeg | 6.1.1, 2 encoder/filter threads |
| Media | FFmpeg `lavfi` `testsrc2` + `sine` fixtures only; no licensed or customer media |
| Sampling | 200 ms `/proc` RSS/CPU and workspace byte sampling; readiness probed every 3 s to respect the unchanged API rate limit |
| Scripts | `scripts/create-benchmark-fixtures.mjs`, `scripts/measure-pipeline.mjs` |

## Fixtures

Generated deterministically by `scripts/create-benchmark-fixtures.mjs`. Exact characteristics are printed by the generator alongside each measurement so a reader can judge applicability.

## Results — measured 30-second fixture

Fixture: 1280×720, 30 fps, H.264 video + mono AAC 48 kHz audio, 10,598,333 bytes. Generated with `testsrc2` + `sine`; fixture-generation wall time was 8,350 ms. Worker was non-root and isolated in the Phase 3C review database/bucket/prefix. The benchmark script sampled local process/workspace state every 200 ms and readiness every 3 s; API rate limiting was respected.

| Preset | State | Wall time | Real-time factor | Peak worker RSS | Temp workspace peak | Artifact bytes | Source download | Readiness |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Quick Analysis | completed | 29.71 s | 0.99× | 142.4 MiB | 11.02 MiB | 1,258,245 | 10,598,333 | 9 × HTTP 200, max 15.8 ms |
| Full Analysis | completed | 65.82 s | 2.19× | 142.6 MiB | 15.95 MiB | 7,662,753 | 10,598,333 | 21 × HTTP 200, max 21.2 ms |

Persisted stage durations (zero means an internal stage or a sub-operation below the stage timer resolution): Quick — scene detection 3.007 s, keyframes 9.006 s; Full — scene detection 3.003 s, keyframes 8.997 s, scene thumbnails 9.007 s, proxy 17.992 s. Worker `/proc` CPU tick deltas were 180 and 288 ticks respectively; this is aggregate worker CPU sampling, not decoder-only attribution. Workspace bytes were 10.11 MiB after each run, not zero, because the bounded source cache intentionally retains a verified source until TTL/eviction; no attempt directory remained. `reserved_bytes` was settled by the pipeline's existing reservation system.

## Larger controlled fixture characteristics

A 5-minute 1280×720/30fps H.264 + mono AAC 48 kHz synthetic fixture was generated: 105,784,777 bytes, FFmpeg generation wall time 98,942 ms. It was not run through the full pipeline in this phase because the completion gate requires progressively controlled runs and the 5-minute fixture already consumed approximately 99 seconds merely to generate. No 15-minute fixture was started. These values are fixture-generation observations, not processing-capacity claims.

## Interpretation limits

The 30-second fixture is synthetic and one worker was serialized. Results are not production throughput, concurrency, full-movie capacity, or a guarantee for variable codecs/containers. Short subprocess peaks can be missed by sampling; CPU ticks include Node/sandbox orchestration. The source cache reduces repeated downloads within a run, but the measured script records the source-sized input once per pipeline. No extrapolation from this table is permitted.

