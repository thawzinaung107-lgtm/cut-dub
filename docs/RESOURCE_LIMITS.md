# Processing resource limits — Phase 3A

## Host evidence and reservation

Preflight observed 4 vCPUs, 7,941 MiB RAM, 5,643 MiB available and 74 GiB free disk; no swap. These are host snapshots, not reserved or production-certified capacity. Existing PostgreSQL, RustFS, API, frontend, previews and unrelated applications remain running. RustFS already has a 768 MiB/1.5 CPU container limit; this phase does not alter it.

| Boundary | Development policy |
|---|---|
| Workers | One exclusive worker per selected database; one concurrent media job |
| Per user | One queued/running/cancelling processing job across projects |
| FFprobe threads | Maximum two where codec supports it; OpenBLAS one, OMP two |
| Worker cgroup | MemoryHigh 1.5 GiB, MemoryMax 2 GiB, swap 0, CPUQuota 150%, TasksMax 64 |
| Node heap | 1 GiB old-space ceiling; not total process memory |
| Probe subprocess | 1.5 GiB address space,60 CPU seconds,64 file descriptors,256 per-UID processes/threads; service aggregate64 tasks, no core dump |
| Total attempt deadline | 120 seconds, including download; configurable |
| Kill escalation | SIGTERM then SIGKILL after 500 ms; process-group termination/reaping |
| Maximum input | 2 GiB, independently bounded by existing upload policy |
| Temporary workspace quota | 3 GiB; check exact expected size and stream byte count |
| Free disk reserve | At least 5 GiB beyond the input size before admission/execution |
| Probe output | 1 MiB total stdout+stderr; JSON at most 128 streams |
| Video duration | 7,200 seconds provisional maximum; missing video duration cannot pass |
| Redis | 192 MiB noeviction, 256 MiB container, 0.5 CPU, 64 tasks |
| Retry | Three automatic attempts; exponential backoff starting 2 seconds |
| UI polling | Sequential, 2 seconds active / 10 seconds idle, paused hidden, abort on unmount/account change |

The workspace quota applies to the single exclusive worker's input workspace, not whole-object-store usage. No derived video files are produced. Physical storage staging/final copies and existing uploads remain separate capacity costs. A rejected processing job does not delete original objects or release upload accounting.

## Operator configuration

`server/processing/config.ts` is the executable validation contract. Settings include PROCESSING_REDIS_URL, PROCESSING_QUEUE_PREFIX, PROCESSING_WORKSPACE_ROOT, PROCESSING_HEARTBEAT_MS, PROCESSING_LEASE_MS, PROCESSING_RECONCILE_MS, PROCESSING_TIMEOUT_MS, PROCESSING_KILL_GRACE_MS, PROCESSING_RETRY_BASE_MS, PROCESSING_MAX_INPUT_BYTES, PROCESSING_TEMP_QUOTA_BYTES, PROCESSING_MIN_FREE_BYTES, PROCESSING_MAX_OUTPUT_BYTES and PROCESSING_MAX_DURATION_SECONDS. Executable paths, allowed demuxers, thread count and worker concurrency are fixed trusted policy, not request options. Lease must cover at least three heartbeat periods. Keep separate `_test`/`_e2e_test` databases and `-test` queue/bucket namespaces.

Systemd unit is the actual 2 GiB aggregate boundary, not a claim that Node heap size alone limits native subprocess allocations. Do not run production worker execution without its supervisor limits. Fixed per-process CPU/address-space limits supplement timeout/output bounds. Host disk free changes after admission; runtime repeats the check and bounds actual writes, but a shared filesystem still needs host monitoring/alerting and an approved dedicated-volume policy before production.

## Controlled measurements

`scripts/measure-processing.mjs` samples worker /proc RSS/high-water/CPU, waited child CPU, temporary bytes and concurrent API readiness responses during a small real job. It requires a dedicated fixture session supplied through environment (never printed). `/proc` waited child CPU includes sandbox orchestration, not decoder-only CPU attribution. Record cgroup memory peak and Redis INFO memory alongside the script. Tiny probe processes can be shorter than the 20 ms sampling interval; do not invent missed peaks or claim complete CPU profiling.

Controlled pressure must use a bounded fixture and strict process/cgroup memory/CPU limits; never fill the disk, allocate all RAM or rerun a full slow case merely to establish a baseline. Exact executed success/failure/cancel cleanup, CPU/memory/disk values and API response observations belong in PHASE_3A_REPORT. These development samples establish functionality, not production scalability, supported concurrency, 2 GiB throughput or sustained 120-minute processing performance.

## Controlled pressure procedure and operational warning

Use only the disposable Phase3A review API and strict transient cgroup ceilings; `scripts/processing-pressure.mjs` allocates64MiB for a brief CPU/memory sample. The executed10%CPU-capped run made one readiness request (200,~1.9s); this is not a sustained responsiveness benchmark. Never exhaust host RAM/disk or disturb sibling services.

Redis observed `vm.overcommit_memory=0` and warned background persistence may fail under pressure. No global kernel tunable was changed. Monitor persistence; PostgreSQL reconciliation remains required. The original `nproc32` ceiling counted every thread under the shared service UID and blocked valid probes when test/review workers coexisted; it is now256, with each actual service constrained by TasksMax64. FFprobe does not need `/proc`; removing that mount preserves stricter filesystem isolation and compatibility with systemd ProtectKernelTunables.

