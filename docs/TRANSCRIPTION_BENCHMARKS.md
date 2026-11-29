# Transcription benchmarks

Measured with `npx tsx scripts/measure-phase4b.ts` on Linux x64, Node 22.23.4, four visible CPUs. Corrected run elapsed time: 6.35 seconds. Every operation, including asynchronous PCM reads, is awaited sequentially. One warm-up precedes 20 planning, 10 slicing, or five merge/export iterations.

These are local synthetic-fixture measurements. No commercial provider, object-store network latency, speech accuracy, invoice, peak worker RSS or production capacity is represented.

## Planning and bounded reads

| Operation | Median | p95 |
|---|---:|---:|
| Plan 90-minute source metadata | 0.35 ms | 20.73 ms |
| Plan with 10-minute provider ceiling | 0.27 ms | 0.54 ms |
| Await 5-second PCM slice and WAVE reconstruction | 1.80 ms | 3.14 ms |

Default planning produced 1, 1, 4 and 19 chunks for 30 seconds, five minutes, 15 minutes and 90 minutes respectively. Requested durations including overlap were 30, 300, 909 and 5,454 seconds.

The timed audio fixture is 30 seconds of canonical 16 kHz mono s16le PCM: 960,044 bytes. The five-second slice occupies bytes 320,044 through 480,043, 160,000 PCM bytes (16.67% of the artifact), plus a fresh 44-byte WAVE header. Reading all five chunks under a ten-second target and 1.5-second overlap yielded 1,364,480 bytes including header probes. The in-memory storage seam records the ranges it yields; it is not a storage throughput benchmark.

## Merge and export

| Operation | Median | p95 |
|---|---:|---:|
| Merge exactly 1,000 segments / 17 chunks | 6.85 ms | 19.04 ms |
| Merge exactly 5,000 segments / 84 chunks | 31.64 ms | 62.25 ms |
| Merge 600 chunks with actual boundary copies | 6.48 ms | 158.14 ms |
| Prepare 1,000 cues including input allocation | 4.95 ms | 41.76 ms |
| SRT / 1,000 cues | 6.26 ms | 9.30 ms |
| WebVTT / 1,000 cues | 2.47 ms | 7.25 ms |
| Text / 1,000 cues | 0.18 ms | 4.92 ms |
| JSON / 1,000 cues | 2.65 ms | 5.14 ms |
| Prepare 5,000 cues including input allocation | 14.72 ms | 17.43 ms |
| SRT / 5,000 cues | 12.42 ms | 17.89 ms |
| WebVTT / 5,000 cues | 16.91 ms | 21.11 ms |
| Text / 5,000 cues | 0.76 ms | 4.92 ms |
| JSON / 5,000 cues | 10.00 ms | 20.43 ms |

The overlap fixture contains 600 chunks, 1,798 input segments, and 599 boundary pairs; merging retained 1,199 segments. Repeated SRT bytes and planned chunk identities were identical.

## Corrections and limits

The former 0.01 ms slicing figure measured promise initiation rather than completed slicing and is withdrawn. The former “600 chunks” case actually created ten chunks without boundary copies. The former “1,000 / 20,000 segments” cases actually contained 1,020 / 20,040. Those named-workload results must not be reused.

Large audio is exercised here through planner metadata, not a multi-hour provider upload. The development defaults remain 300-second target chunks, 1.5-second overlap and one provider request in flight; they are not universal provider limits. Real-provider latency, charged cost, licensed-speech accuracy, worker RSS and temporary-disk measurements remain pending approved commercial verification. No API keys or commercial credits were used.
