# Cap & Dub Current State Audit

## Scope and evidence

This audit covers the checkout at `/root/projects/cap-dub`, the served preview at `http://169.58.100.91:5180/`, and the supplied Figma URL. Findings marked **Verified** come from repository inspection, a production build, dependency audit, direct HTTP inspection, or browser interaction. Findings marked **Assumption** or **Recommendation** require product or infrastructure confirmation.

The Figma URL resolves to a document titled `CineFlow - Minimal Premium SaaS UI UX`. Its static page metadata was accessible, but the thumbnail endpoint returned HTTP 404 and the design canvas was not available to the audit tools. Detailed Figma measurements are therefore not verified.

## Baseline and repository

- **Verified:** The checkout did not contain Git metadata when discovered. A new repository was initialized before documentation edits.
- **Verified:** Baseline checkpoint: `5ee68f6 chore: checkpoint cap-dub phase 1 baseline`.
- **Verified:** The checkpoint includes `src`, `index.html`, `package.json`, `package-lock.json`, Vite configuration, and TypeScript configuration. `dist` and `node_modules` remain untracked generated/install artifacts.
- **Verified:** The application is a Vite React TypeScript project with seven application source files and roughly 1,000 source lines.
- **Verified:** There is no backend source, database schema, API client, authentication integration, environment file, upload service, queue, worker, or provider adapter in the repository.
- **Verified:** Runtime dependencies are only `react` and `react-dom`. Vite, TypeScript, Tailwind CSS, and the React plugin are development dependencies.
- **Verified:** No test, lint, or format scripts are defined in `package.json`.
- **Verified:** `npm run build` passes. The built JavaScript bundle is approximately 252 kB before gzip and the CSS bundle is approximately 18 kB before gzip.
- **Verified:** `npm audit --omit=dev --audit-level=moderate` reports zero production vulnerabilities at audit time.

## Routes and application state

- **Verified:** There is one document route. `App.tsx` switches between `dashboard`, `create`, and `editor` using React state.
- **Verified:** Browser refresh loses screen, wizard step, project data, and editor state.
- **Verified:** The URL does not encode the current project, screen, wizard step, or language.
- **Verified:** `projects` and `overview` both open the dashboard. `editor` opens the editor. Other sidebar entries are not implemented as pages.
- **Verified:** Billing, preferences, subtitles, voice studio, thumbnails, and media library produce a toast indicating that the feature is coming soon.
- **Risk:** Route-local state prevents deep links, browser back/forward support, refresh recovery, shareable project URLs, and reliable language switching.

## Verified functional surface

### Dashboard

- Renders a sidebar, greeting, primary create/editor calls to action, four feature cards, and three recent project cards.
- Feature cards route to wizard steps for recap, subtitles, and voice. Thumbnail Studio displays a coming-soon toast.
- Recent projects set the project name and open the editor.
- Search, avatar, upgrade plan, billing, and preferences are visual controls without functional behavior.

### Create wizard

- Five local steps exist: Source, Script, Voice, Style, and Export.
- Source accepts a browser file selection and drag/drop event. It records only filename and formatted size; it does not retain, upload, validate, transcode, or inspect the file.
- Project name and format are editable in memory.
- Script editing and word count work in memory. The sample script is static.
- Voice and visual style choices update in memory. The language note is hardcoded to Burmese.
- Export changes local state after a fixed timeout and shows an export-ready panel. No render request, download, output URL, job ID, or server interaction exists.
- Back navigation works for visited steps. There is no validation for missing file, empty name, empty script, unsupported media, or content limits.

### Editor

- Play/pause, reset, forward ten seconds, speed selection, and timeline zoom update local state.
- The video preview is a dark placeholder with a play control; it does not render source media or captions.
- Media library, import media, inspector values, caption values, and timeline tracks are static presentation.
- Export uses a fixed 1.8 second timer and then changes the button label. It does not produce a file.
- The displayed autosaved status is not backed by persistence.

## Browser verification

- **Verified:** The preview responds with HTTP 200 and a Vite-built Cap & Dub document title.
- **Verified:** Desktop browser inspection at 1440x900 found the expected dashboard controls and no page errors.
- **Verified:** The five-step wizard was exercised end to end. It reached the export-ready state without browser errors.
- **Verified:** The editor was opened and rendered without browser errors.
- **Verified:** At a 390x844 viewport the document reported no horizontal page overflow. This does not prove that every editor panel is usable at that width.
- **Observed risk:** The editor keeps fixed-width media and inspector sidebars in its layout. At mobile widths those panels are likely compressed or visually unusable rather than intentionally reflowed.
- **Observed risk:** Accessibility extraction exposed mojibake for some symbol characters, such as the media-library icon. The visual screenshot rendered the intended symbols, but Chromium and screen-reader output must be checked before release.
- **Verified:** Google Fonts links request Plus Jakarta Sans and Padauk. There is no locale-sensitive font selection.

## Design consistency

- **Verified:** The dominant palette is white with light blue `#55CFF7` accents and black `#111111` text, matching the requested brand direction at a high level.
- **Verified:** The source uses many inline Tailwind color literals instead of a complete token system. Existing CSS defines only a small set of theme variables.
- **Verified:** The desktop dashboard uses a fixed 248px sidebar, fixed spacing, and a wide content canvas. There are no explicit tablet/mobile navigation patterns.
- **Verified:** The visual style is premium/minimal in the supplied screenshot: restrained borders, rounded cards, white space, and light-blue hero band.
- **Gap:** Contrast, focus visibility, reduced motion, keyboard order, semantic headings, and screen-reader labels are not comprehensively specified or tested.
- **Gap:** The brand mark is a black square with a `D` text glyph rather than a verified final brand asset.

## Localization audit

- **Verified:** UI strings are hardcoded across `App.tsx`, `Dashboard.tsx`, `Sidebar.tsx`, `Wizard.tsx`, and `Editor.tsx`.
- **Verified:** There is no locale state, locale switcher, translation resource, persistence key, message formatter, or Burmese UI translation.
- **Verified:** Validation, notifications, tooltips, loading labels, errors, and empty states are not centralized.
- **Verified:** The global font stack places Padauk after Plus Jakarta Sans, which does not guarantee deliberate Burmese typography or correct mixed-script fallback.
- **Required design decision:** Use one centralized message catalog with locale-aware formatting, preserve route and draft state across locale changes, persist the selected locale, and test Burmese line wrapping at all supported breakpoints.

## React and Remotion audit

- **Verified:** React is used for all application and editor UI. Remotion is not installed or integrated.
- **Verified:** The current editor model is presentation-only; there is no composition schema, frame clock, media asset model, caption cue model, or render contract.
- **Recommendation:** Keep normal workspace UI in React with CSS or Motion. Introduce Remotion only for deterministic, renderable video compositions and use the Player as a preview surface backed by the same composition input schema.
- **Recommendation:** Keep Remotion composition code separate from application state, API handlers, and provider adapters.

## Production blockers, ordered

1. **P0 - No persistence or backend:** projects, uploads, drafts, jobs, users, and exports do not exist outside a browser session.
2. **P0 - Export is simulated:** there is no render pipeline, object storage, download, job status, or failure handling.
3. **P0 - No authentication or authorization:** all workspace and project boundaries are absent.
4. **P0 - Upload safety is absent:** no file-size/type validation, virus scanning, signed upload, retention policy, or media isolation.
5. **P1 - No localization architecture:** Burmese support cannot be delivered consistently from hardcoded strings.
6. **P1 - No routed application model:** refresh, deep link, back/forward, and workflow recovery are unsupported.
7. **P1 - Editor is a visual prototype:** timeline, media, captions, inspector, and preview do not represent real media state.
8. **P1 - No automated tests:** regressions in the wizard, editor interactions, accessibility, and bilingual layout will be difficult to detect.
9. **P2 - Design system and responsive behavior are incomplete:** tokens, component states, responsive layouts, focus states, and typography rules need formalization.

## Assumptions requiring confirmation

- The intended production deployment will use a browser-based SaaS with user accounts and multi-project workspaces.
- Media files may be large enough to require direct-to-object-storage uploads and asynchronous processing.
- AI transcription, translation, script generation, voice, and rendering workloads are asynchronous and should be charged against credits.
- The product needs English and Burmese UI, with Burmese captions and narration as a first-class workflow.
- The final Figma file remains the source of truth for exact visual measurements once access is available.

## Phase 1 exit recommendation

The application is suitable as a visual prototype and workflow reference. It is not production-ready. Approve Phase 2 only after confirming the product decisions in `IMPLEMENTATION_PLAN.md`, especially identity/workspace ownership, media retention, provider selection policy, billing model, and target video limits.
