# Project management — Phase 2B

The dashboard now queries authenticated project data. Hardcoded recent-project cards are removed. Five types are available: AI Movie Recap, Subtitle Studio, Voice & Dubbing, Video Editor and Thumbnail Studio. The hero and workspace brand remain white/light-blue/black; project cards live in an independently scrolling library.

## User workflows

- New project creates one real project with title/type, default settings, draft v1 and initial revision. A synchronous creation lock prevents double clicks; retries reuse a UUID key.
- Recent/All show active projects. Archived and Trash are separate owner-scoped views. Search matches title; type/status filters, sorting and pagination run on the server.
- Rename, duplicate, archive/unarchive and trash/restore use expected revisions. Conflicts refresh rather than force overwrite. Delete is soft deletion; no hard-delete operation is exposed.
- Continue editing opens `/projects/:id` and loads its authorized settings/state. Last-opened time is updated separately without a content revision.
- Wizard: current step, title/description, local source metadata, language, aspect ratio, resolution, script and voice/style preferences persist. Required name/local source and script are validated before advancing.
- Save and exit flushes pending saves. Refresh and reopening restore the saved step/screen. Logout/login can return the same user to their project.
- Revision history lists retained snapshots and restores a selected one as a new revision.

## Privacy policy

Projects are private to `owner_id`, always derived from the session. User, Admin and Super Admin have the same project ownership restriction. No role bypass exists. A foreign project ID produces the same 404 as a nonexistent ID across details/drafts/revisions/mutations. Any future support/admin access policy requires explicit product/security approval and audit design.

Archived/deleted projects are owner-readable, but editing is blocked until the proper lifecycle restoration. Trash restore retains an archive flag if the project was archived before deletion. Duplicating creates a new UUID with independent settings/state/revision history, not a second reference to the source draft.

## Real functionality versus placeholders

Real: authentication, project CRUD/lifecycle, private persisted metadata/settings/drafts, optimistic revisions, idempotency, local recovery, version history, supported editor preferences and server filtering/pagination.

Unavailable: uploads, object storage, source playback, clip editing, transcription, translation, generated scripts, voice synthesis, dubbing, image generation and rendering/export. The source picker stores only filename/size with `local_pending_upload`. Review explicitly says rendering is unavailable and opens the editor without manufacturing an output. Timeline/preview say placeholder/layout only. Empty track references are future schema preparation, not processed media.

## Operations

Migration: `migrations/0001_gorgeous_paibok.sql`, applied through `npm run db:migrate`. New relational tables: projects, project_settings, project_drafts, project_revisions, project_activity and project_idempotency. See API_CONTRACTS, PROJECT_STATE_SCHEMA and AUTOSAVE_AND_RECOVERY for concrete contracts. Phase 2B introduces no worker, storage service, reverse proxy or production deployment.
