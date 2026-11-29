# Project state schema

`shared/projects.ts` is the shared Zod contract and TypeScript source of truth. The initial persisted document uses `schemaVersion: 1`; unknown versions/fields are rejected, not silently coerced. Future schema changes require an explicit migration before changing this literal.

## Relational metadata

`projects` stores UUID id/owner, trimmed title, optional description, type, workflow status, revision, creation/update/open/archive/delete UTC timestamps. `project_settings` stores source/target language, aspect ratio and output resolution preference. Current wizard step lives canonically in the versioned JSON document; it is not redundantly copied into a mutable metadata field.

Types: `movie_recap` (AI Movie Recap), `subtitles` (Subtitle Studio), `voice_dubbing` (Voice & Dubbing), `video_editor`, `thumbnail`. Status: `draft`, `in_progress`, `ready`; status indicates preparation, never that a render exists.

## JSONB draft document

- `screen`: `create|editor`, selecting which workspace reopens.
- `wizard`: `currentStep` (1–5), local `fileName`/`fileSize`, `sourceState: local_pending_upload`, script, voice preference and visual style.
- `editor.timeline`: fps, duration in frames, zoom.
- `editor.tracks`: stable UUID track ids, kind (video/audio/caption), name and clip references with asset UUID/start/duration frames.
- `editor.captions`: enabled flag, style, bounded cues with UUID/text/start/end frames.
- `editor.audio`: muted flag, 0–1 volume and voice-track references.
- `editor.preview`: frame and playback speed preference.
- `editor.canvas`: width/height, bounded to 7680.
- `editor.preferences`: snap and safe-area flags.

Tracks/cues/voice references are bounded preparatory structures, not edited clips or processed captions. Phase 2D adds uploaded original assets and native preview through the extension below; legacy filename-only records still contain no bytes and are never an upload receipt. Full temporal consistency and actual timeline composition remain future work.

## Snapshot model

`project_drafts` holds one current state per project. `project_revisions` holds complete snapshots of title, description, type, status, settings and state keyed by project/revision. Restore copies a retained snapshot into a new revision; it does not rewind the revision counter, owner, identity or lifecycle timestamps. Last 30 snapshots are retained transactionally. `project_activity` records actor/event/revision/time; owner-only access applies at the application boundary.

## Supported controls

The wizard persists source metadata, title/description, language/aspect/resolution, script, voice/style choices, current step and screen. Editor persists speed, zoom, caption/audio preferences, snap and safe-area settings. Phase 2D native preview applies playback speed/audio preferences to originals; timeline/caption settings still do not claim processed output. No Remotion, FFmpeg or FFprobe is installed by this phase.

## Phase 2D additive source asset extension

Version 1 gains optional nullable `wizard.sourceAssetId` and `sourceState: uploaded` alongside legacy `local_pending_upload`. Old documents still load without a rewrite. New source eligibility requires a server-completed, owner-authorized linked video asset; filename-only state no longer permits advancing a new source workflow. Saves/restores validate the source relationship transactionally, and duplication copies shared immutable media references. Upload status lives in media sessions/assets, not a client-generated success field. Width/duration/codec metadata remain null without reliable probing. Source replacement retains earlier references for history rather than deleting shared media.
