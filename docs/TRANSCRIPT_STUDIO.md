# Transcript Studio

## UI contract

`src/components/TranscriptStudio.tsx` is a presentational/editor component. It accepts a source URL (audio or video), timed segments, progress, chunk counters, status, provider/language labels, caller-supplied labels, and callbacks for start/cancel/retry/seek/edit/save/search/history/restore. It does not fetch provider data, own persistence, or translate transcript text.

The source player follows the existing media element. Selecting a timestamp sets `currentTime` to the segment start and plays when the browser permits it; the callback also receives the segment. The active segment follows playback position. Search filters visible segment text locally and optionally reports the query to the caller.

## States and controls

- `idle`/`empty`: source and an empty-state message; start is enabled when supplied.
- `loading`/`processing`: progress bar, bounded percentage, optional `current chunk / total chunks`, disabled start, and cancel.
- `partial`: visible status notice while partial segments are available.
- `ready`: transcript-ready status and editable segment list.
- `error`: alert plus retry when supplied.

Editing opens text plus start/end time fields. Accepted timecodes are seconds, `m:ss`, or `h:mm:ss`; end-before-start and unusable values remain local validation errors. Save emits a new segment through `onSave`; Escape or cancel discards the draft. History and restore-original are callbacks, so the component never pretends to persist a change.

## Accessibility, responsiveness, and localization

Buttons, inputs, progress, status, and error regions have accessible labels/roles. Timestamp buttons are keyboard controls. CSS uses the existing design tokens, a two-column desktop layout, a single-column layout below the responsive breakpoint, touch-sized controls on narrow screens, focus-visible outlines, and reduced-motion handling.

All displayed copy can be provided through `labels`; this keeps English/Myanmar UI localization outside the transcript data model. Transcript text remains byte-for-byte caller data and is not rewritten when the UI language changes. Source media is optional, so a safe preview can render metadata and segments without publishing a permanent media URL.

## Data safety

The component receives a signed/local source URL from an authorized parent. Treat a signed URL as a temporary bearer credential: do not persist it in component state beyond normal media use, logs, analytics, or exported transcript text. Authorization, owner checks, version conflicts, and server-side export selection belong to the API/service.

## Verified in a real browser

Reviewed against the corrected playable preview (frontend 5201, API 3009, `capdub_phase4b_review_test`, private `capdub-phase4b-review-test` bucket, dedicated queues). The replacement fixture uses real private MP4/WAV objects, the actual service and worker, and a local mock STT endpoint; the older in-memory fixture is retained as historical data.

| Surface | Result |
|---|---|
| Desktop 1440×900 | Transcript loads with per-segment timestamps, active-segment highlight, search field, per-segment edit affordance |
| Mobile 390×844 | Single-column layout, bottom navigation, no horizontal overflow; the body scrolled rather than clipped |
| Laptop 1280×720, tablet-landscape 1024×768, tablet 768×800, small mobile 360×740 | Transcript restored after reload; document width matched viewport width; source video readyState 4 |
| Private source playback | 30-second video loaded with no media error; click-to-seek moved playback to 2.5 seconds and started it |
| English / Myanmar switch | UI copy switches; transcript body text stays in its original language; the save notice re-renders translated |
| Edit + save | Saved through the real `PATCH`; revision advances and the edit persists across a language switch and reload |
| Version history | Lists provider and manual revisions with provenance and timestamps; restore actions offered per revision |
| SRT / WebVTT / text / JSON | All four downloadable from the active revision with correct timings |

The committed opt-in Playwright spec also passed 6/6 projects in 43.1 seconds against the playable review stack: private video load, unsaved editor text through EN/MM switching, save/reload persistence, and restoration through the real editor. Screenshot capture in the interactive WebKit tool intermittently yielded black/stale frames; DOM readiness/viewport checks and Playwright results were used alongside the valid settled captures rather than claiming those bad frames as visual proof.

The Myanmar UI is machine-translated and is not reviewed by a native speaker. Keyboard-only traversal and screen-reader output were not audited, and no accessibility certification is claimed. The edit exercised an English transcript; a Myanmar transcript was rendered by fixtures but not edited in the browser.
