# AI readiness contract — Phase 3C

## Purpose

The version-2 provider-neutral media analysis manifest is the single handoff contract a future AI feature consumes. It contains verified local measurements and artifact references only. **No field in this contract is a generated AI result.** There are no transcripts, captions, descriptions, translations, voice outputs, embeddings or confidence scores, and the schema has no place to put any.

## Manifest envelope

```jsonc
{
  "version": 2,                     // contract version, integer literal
  "kind": "media_analysis",
  "runId": "<pipeline run uuid>",
  "preset": "full_analysis",
  "presetVersion": 1,
  "generatedAt": "<ISO 8601>",
  "source": {
    "assetId": "<uuid>",
    "container": "mov,mp4,m4a,3gp,3g2,mj2",
    "durationUs": 15000000,          // verified, integer microseconds
    "fingerprint": "<sha256 hex>",   // identity of the exact bytes analysed
    "videoCodec": "h264", "audioCodec": "aac",
    "width": 1920, "height": 1080, "frameRate": 24, "rotation": null,
    "streams": [ /* ProbeStream[] with index, type, codec, duration, startTime, ... */ ],
    "selectedAudioStreamIndex": 1,
    "selectedAudioStartUs": 0,
    "sizeBytes": 24000000
  },
  "config": { /* validated request overrides actually applied */ },
  "scenes":   [ { "id": "scene-0001", "startUs": 0, "endUs": 4200000, "durationUs": 4200000, "method": "detected", "score": null } ],
  "frames":   [ { "timeUs": 2100000, "artifactId": "<uuid>", "sceneId": "scene-0001" } ],
  "thumbnails": [ { "timeUs": 7500000, "artifactId": "<uuid>" } ],
  "sceneThumbnails": [ { "timeUs": 2100000, "artifactId": "<uuid>", "sceneId": "scene-0001" } ],
  "audio":    { "artifactId": "<uuid>", "sampleRate": 16000, "channels": 1, "durationUs": 14980000, "streamIndex": 1 },
  "waveform": { "sampleRate": 16000, "samplesPerBucket": 1600, "peaks": [0.12, 0.98] },
  "proxy":    { "artifactId": "<uuid>", "width": 1280, "height": 720, "frameRate": 24, "durationUs": 15000000, "audioCodec": "aac",
                "timeline": { "mapping": "linear", "speedFactor": 1, "sourceStartUs": 0, "sourceDurationUs": 15000000 } },
  "artifacts": [ { "id": "<uuid>", "kind": "keyframe", "ordinal": 0, "mimeType": "image/jpeg", "size": 67503,
                   "checksum": "<md5 base64>", "stageKey": "keyframe_extraction", "metadata": {} } ],
  "integrity": { "algorithm": "md5-base64", "verified": true,
                 "artifacts": [ { "id": "<uuid>", "checksum": "<md5 base64>", "size": 67503, "sizeVerified": true } ] },
  "availability": { "requiredComplete": true, "missingOptional": [], "warnings": [] },
  "versions": { "manifest": 2, "pipeline": 1, "preset": 1, "algorithms": { "scene_detection": 1 } },
  "readiness": { "transcription": { "status": "ready", "requires": ["verified_duration","audio_stream","audio_artifact"], "missing": [] } },
  "partial": false
}
```

## Timestamp convention

All timestamps are integer microseconds from the start of the verified source timeline. `scenes` are half-open `[startUs, endUs)`, gapless, ordered, and end exactly at `source.durationUs`. `frames[].timeUs`, `thumbnails[].timeUs` and `sceneThumbnails[].timeUs` must be `< source.durationUs`. The proxy timeline records explicit linear source mapping with `speedFactor: 1`; no resampling, trimming or speed change is applied by the proxy stage.

## Validation

`analysisManifestSchema` (zod) enforces the shape and these semantic rules, all covered by tests:

- Scene timeline completeness, gaplessness and ordering.
- Every frame/thumbnail references an artifact in `artifacts`.
- Frames fall inside their declared scene when `sceneId` is set.
- Proxy duration matches the declared source duration within tolerance and speed factor is 1.
- Integrity coverage equals artifact coverage; no unknown integrity entries.
- `partial` and `availability.requiredComplete` are mutually exclusive: a partial result cannot claim required completeness, and a complete result cannot leave a required artifact missing.
- An `audio` reference requires a recorded selected stream index.

## Readiness semantics

`readiness[task]` is `{ status: 'ready' | 'blocked', requires: string[], missing: string[] }`. `ready` means every listed local prerequisite artifact exists and is verified. It is **not** a statement that an AI model is available, configured, permitted or will succeed.

| Task | Required local prerequisites |
|---|---|
| transcription | verified duration, audio stream, audio artifact |
| visual_analysis | verified duration, scenes, representative frames |
| subtitle_generation | verified duration, audio artifact, scenes |
| recap_generation | verified duration, scenes, representative frames |
| translation | verified duration, audio artifact, scenes |
| dubbing | verified duration, audio artifact, waveform |
| clip_selection | verified duration, scenes, proxy |

A preset that produces only audio cannot make `clip_selection` ready; the manifest reports it `blocked` with the concrete missing prerequisites instead.

## Access

`GET /api/v1/pipelines/:id/manifest` returns the manifest for an owner-authorized, live project/source association. Artifact bytes are never embedded; object keys, ETags and credentials are never included. Signed URLs are minted on demand by the existing artifact URL endpoint and are **never** persisted in the manifest. Removing the project/source association revokes HTTP access without deleting stored bytes or the manifest row.

## Change policy

The contract is versioned by `version` (currently `2`). Adding a field requires a new version and a migration note; consumers must tolerate unknown optional fields and must not treat `readiness.ready` as a guarantee of AI output quality.
