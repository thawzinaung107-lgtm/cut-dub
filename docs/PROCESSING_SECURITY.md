# Processing security — Phase 3A foundation and Phase 3B derivatives

## Authorization boundary

Processing endpoints reuse database sessions and CSRF. Ownership is session-derived; no role grants a private-project bypass. Project/asset linkage, complete immutable upload, active project lifecycle, asset ownership and deletion state are checked before acceptance and again at worker claim. Input accepts an asset UUID and fixed job type, not object keys, endpoints, owner IDs, filenames, arbitrary executable arguments or filesystem paths. Queue messages contain only opaque job/generation identifiers.

The media worker accesses storage through the server adapter with pinned ETag, expected bytes and checksum. Credentials stay in restricted service configuration; subprocess environment is cleared and credentials never appear in argument arrays. Public DTOs omit raw queue IDs, leases, storage paths and SDK details. Logs and errors use safe codes; raw provider errors and media stderr are not emitted.

## Process boundary

Worker identity is `capdub-media`, a dedicated non-login system account. Root startup/probing is refused. Source release is root-owned under `/opt/capdub-phase3a`; only `/var/lib/capdub-phase3a` is service-writable. Systemd applies ProtectHome/ProtectSystem, private temporary/device views, no-new-privileges, empty capabilities, task/FD/CPU/memory limits and loopback-only network access. PostgreSQL, RustFS and Redis remain loopback services.

FFprobe additionally runs through a fixed project-owned bubblewrap launcher with user/PID/network/IPC/UTS namespaces, dropped capabilities, read-only runtime libraries and one read-only `/input`. No host `/proc` is mounted. Its environment contains no storage/database/session configuration. A root-installed path-specific AppArmor profile allows that launcher's user namespace on Ubuntu; the host-wide unprivileged-userns restriction remains unchanged. This AppArmor profile is **not** a comprehensive decoder MAC policy. The namespace view, non-root identity and resource ceilings provide separate protections.

Only allowlisted demuxers and `file` protocol are enabled. Playlists, concat scripts and arbitrary URLs cannot enable network protocols. External local references cannot see host user/configuration/data directories through the sandbox. The read-only `/usr` runtime is visible; this is not a claim that no byte outside `/input` is visible. No generic media URL fetch service exists.

## Resource and workspace boundary

Opaque attempt directories are created under a service-owned mode-0700 root; user filenames do not form paths. Worker checks ownership, mode, directory/symlink safety, expected input size, temporary quota and free disk. Downloads are streamed, checksummed and bounded. FFprobe stdout+stderr, parse size, stream count, execution time, address space, CPU seconds, processes and open files are bounded. Cancellation aborts storage requests and terminates/reaps the detached subprocess process group, escalating to SIGKILL after a short grace period. Parent death handling and the service cgroup contain orphan processes.

Attempt leases fence writes after crashes or database connection loss; unique artifacts and atomic result commits prevent duplicate final metadata. Startup cleanup applies only to private abandoned attempt directories while holding the exclusive worker lock. It never purges buckets, original assets, projects or customer uploads.

## Phase 3B extension

FFmpeg generation uses fixed operation-specific argument arrays with `file,pipe` protocol allowlist and the existing non-root private sandbox; no arbitrary client filter/path/network source is accepted. Optional audio selection is integer global FFprobe `audioStreamIndex` 0–127, verified against the probe before acceptance and again after re-probing; it becomes fixed `0:<index>` mapping, not arbitrary arguments. The bounded re-probed input has pinned ETag, expected size and checksum, but passing probe does not prove decoded media safe. Child address-space/CPU/FD/process ceilings, stderr/stdout caps, total timeout and worker cgroup are layered limits, not decoder exploit-resistance certification. Worker-only JPEG/WAV/MP4 uploads use private attempt-scoped keys and fenced pending→ready records; owner quota is reserved before admission. DTOs expose artifact MD5 for integrity but hide keys, ETags and credentials; signed URL lookup revalidates owner, completed job, live project→asset relation and undeleted source.

Pending/retried/cancelled attempts can leave physical objects after logical reservation release; worker reconciliation removes only stale `pending` attempt objects and records in bounded batches after lease loss/terminal transition. A removed source/project relation revokes **API access** to completed results and signed links but does not delete ready derivatives or adjust their used-byte accounting. There is no automatic ready-object retention purge or TTL; private ready bytes remain until an explicitly reviewed deletion/accounting policy. Keep logs free of signed URLs/media data, and audit references/quota before any separately approved cleanup. Preserve Phase 3A sandbox and existing previews on Phase 3B rollback; see MEDIA_ANALYSIS_MANIFEST and PHASE_3B_REPORT.

## Residual risks

- No antivirus/malware scanner or full decoder validation is installed. Metadata probing is not media sanitization.
- FFprobe and its linked codecs remain native untrusted-input parsers; kernel, namespace and decoder vulnerabilities remain possible. Runtime `/usr` is readable inside the sandbox.
- Dedicated development Redis is unauthenticated but loopback-only. Host-local trusted processes can reach it; production needs an approved ACL/TLS/network/secret design and host hardening.
- Existing local storage credentials are not a fully least-privilege production worker IAM design. Application ownership checks and sandbox credential isolation do not replace provider IAM review.
- Single-host worker/database/storage/queue failures are not HA. AOF everysec may lose recent queue writes; PostgreSQL reconciliation restores accepted work, not lost database backups.
- Legal retention, production cleanup, full security/container/SBOM scanning and production deployment are not authorized by Phase 3A.

Executed authorization, crash, cancellation, malicious-media and resource tests belong in PHASE_3A_REPORT. Do not infer complete sandbox certification from a passing happy-path probe.
