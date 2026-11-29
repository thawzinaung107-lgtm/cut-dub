# Welcome tour — Phase 2C

## Implemented structure

Source evidence: `src/components/tour/{WelcomeTourProvider,TourOverlay,TourPopover,TourSpotlight,TourControls}.tsx`, `model.ts`, `tour.css`, `src/App.tsx`, both `src/locales/*/tour.json`, and `server/preferences/{routes,service}.ts`. This is source inspection, not a runtime verification claim.

`WelcomeTourProvider` owns account-scoped open state, current step, loading/saving/errors and replay. `TourOverlay` portals a native modal `<dialog>` to the document body and measures visible targets. `TourSpotlight` draws a decorative highlight/dimmer. `TourPopover` supplies localized heading, description, progress, language controls and error feedback. `TourControls` supplies Skip, Back, Next and Finish. `model.ts` defines version **1** and exactly four steps:

| Step | Target (`data-tour`) | Meaning and current dashboard target |
| --- | --- | --- |
| 1 | `create` | Start a project; dashboard Create project button |
| 2 | `projects` | Find saved work; dashboard project library |
| 3 | `editor` | Workspace overview; dashboard Open editor button |
| 4 | `export` | Explicit unavailable-output explanation; dashboard export availability note |

Editor/workspace routes also expose an export target, but do not expose every dashboard tour target. Missing targets are expected on replay outside the dashboard. The tour neither navigates to manufacture a target nor creates projects, uploads media, changes a draft, generates content, or renders output. The four-step tour is separate from the five-step persisted project wizard.

## First visit, replay and persistence

After authentication the provider is keyed by user ID. It GETs `/api/v1/preferences` with cookies. A saved `tourVersion < 1` or null `tourCompletedAt` makes the tour eligible to auto-open. Auto-open waits until a dashboard `create` or `projects` target is mounted; opening a project/account route does not force a redirect to the dashboard. Replay starts at step one from sidebar Help/replay, topbar Help, mobile Help, or account replay.

Finish, Skip and Escape share the same completion operation: PATCH `/api/v1/preferences` with `{ "tour": { "version": 1, "completed": true } }`, cookies and the CSRF header read from `capdub_csrf`. The server requires authentication and CSRF, validates version 1 and updates the authenticated user's `tourVersion` and `tourCompletedAt`. Its column-scoped atomic upsert preserves separate locale edits and does not rewrite profiles/projects. Completion is server persisted, not inferred from localStorage. Step progression itself is in-memory; refresh/replay starts again at step one if the tour opens. Replay does not clear the prior server completion before opening.

The provider captures the opening focused element and explicitly restores it after successful completion if it remains connected. GET requests are aborted on cleanup; generation and user guards prevent obsolete responses from controlling a new account. A saving ref suppresses duplicate completion requests while one is pending. Successful repeated completion may update the completion timestamp; no immutable first-completion timestamp is promised.

## Failures and language changes

- Preferences GET failure: no assumed completion or forced modal; show an alert with Retry. Retry reloads preferences. Manual replay is still available.
- Completion PATCH failure: keep the tour open, show an alert and Retry; do not pretend completion was saved. Back/Next clear the displayed save error. There is no local-only dismissal fallback.
- While completion is saving: Back/Next/Skip/Finish are disabled; Escape and step arrow shortcuts do not complete/advance. Language buttons are not disabled by this flag.
- Missing/hidden/offscreen target: show the localized unavailable-target note and a full dimmer; keep controls usable. No target auto-scroll or route transition is implemented.
- EN/MM controls update the shared application locale without closing the tour or replacing the project. In the integrated app, locale changes apply immediately, store `capdub_locale` when possible and queue the signed-in locale PATCH. Server-save failures appear in the shell preference alert with Retry. Because the app callback returns before that queued request finishes, the tour's own language-error branch must not be described as guaranteed to show server persistence failures. Its catch handles thrown/rejected locale callbacks or its standalone fallback.

## Keyboard, semantics and layout

The native `showModal()` dialog supplies browser modal focus containment/background inertness; title and description are associated by ARIA IDs. Normal Tab/Shift+Tab and native button Enter/Space activation are intended. ArrowRight/ArrowLeft advance/back within bounds unless saving or Alt/Ctrl/Meta is held. Back is disabled on step one. Escape requests the same persisted completion as Skip, not an unsaved dismissal; during a failed/offline save the modal remains open. Progress is `aria-live="polite"`; failures use alerts; saving marks the popover `aria-busy`. Decorative spotlight content is hidden from assistive technology. These mechanisms still require browser and assistive-technology verification.

Target bounds are clipped to the viewport, recomputed using resize/mutation observers and captured scroll/resize events, coalesced with requestAnimationFrame. Above 640px the popover is at most 400px wide, positioned below or above a visible target and clamped to 16px margins; absent targets use centered positioning. At ≤640px it becomes a bottom sheet with safe-area padding and internal vertical scrolling. At all sizes the maximum height is `100dvh - 32px`. Reduced-motion styles disable tour transitions/animations. Highlighted background controls are not interactive through the modal.

Required viewport review: **1440×900, 1280×720, 1024×768, 768×800, 390×844, 360×740**, in MY and EN. The first four use desktop-positioned popovers; the last two use bottom sheets. Allow panel/popover scrolling to fit Myanmar content at compact heights. Verify completion, replay, blocked network, missing targets, focus return and resize in the parent's final checks; no tests or screenshots are claimed passed by this document.
