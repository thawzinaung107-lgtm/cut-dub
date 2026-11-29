# Cap & Dub Localization Architecture

## Current implementation — Phase 2C, 2026-11-27

The Phase 1 prototype audit (historical baseline, superseded by Phase 2C) found hardcoded English, no locale persistence and a global font stack. The current app uses `i18next` and `react-i18next`; it is not awaiting library selection.

`src/locales/en/` and `src/locales/my/` each contain six namespaces: `common`, `home`, `auth`, `projects`, `workspace`, and `tour`, with 355 English keys and matching Myanmar keys. This catalog inventory is not a claim that final runtime coverage or translation quality has passed review. `src/lib/i18n.ts` initializes common/home; the auth/project/workspace/tour resource modules register the other bundles as their surfaces load. Keep translations close to these established namespace boundaries, rather than adding the earlier proposed dashboard/create/editor folders.

Measured catalog leaf-string inventory:

| Namespace | English | Myanmar |
| --- | ---: | ---: |
| auth | 39 | 39 |
| common | 78 | 78 |
| home | 28 | 28 |
| projects | 101 | 101 |
| tour | 21 | 21 |
| workspace | 88 | 88 |
| Total | 355 | 355 |

## Locale behavior

- Supported UI locales are `my` and `en`. Myanmar is the default, not browser-language detection or English; English is the fallback for unavailable messages.
- Signed-out selection is stored in `localStorage` under `capdub_locale`. Storage denial falls back to the Myanmar default rather than blocking startup.
- Authenticated session/profile data supplies the database preference and takes precedence on sign-in/session restoration. Language changes update the mounted interface and local preference immediately, then serialize authenticated preference writes. A failed server write displays a retry action rather than claiming persistence.
- `document.documentElement.lang` and locale-specific font tokens change with the selection. Locale changes do not navigate or replace project/draft state; project identity, wizard step and unsaved text must be preserved.
- UI locale remains separate from project media/source/target language. Do not translate user scripts, names or filenames as interface copy.
- Use stable API error codes mapped to client catalog messages, and locale-aware `Intl` formatting where dates/numbers are displayed. Future media/provider errors need catalog coverage when those features are approved; they are not implemented Phase 2C services.

## Preferences and onboarding contract

Authenticated `GET /api/v1/preferences` returns `{ locale, tourVersion, tourCompletedAt }`. Authenticated `PATCH /api/v1/preferences` additionally requires the matching `X-CSRF-Token` and accepts a strict nonempty object with optional `locale: 'my' | 'en'` and/or `tour: { version: 1, completed: boolean }`. The request body limit is 1024 bytes. A column-scoped atomic upsert preserves concurrent locale/tour updates and does not rewrite project or profile data.

The version-1 four-step welcome tour covers create, projects, editor and export. Incomplete users are offered it on the dashboard, not forcibly redirected from project URLs. Next/back, skip/finish, language switching and help/profile replay are localized. Skip/finish persist completion through the CSRF-protected endpoint; persistence failure keeps an explicit retry path. An export explanation does not imply real rendering/export exists.

## Catalog checks and limits

`scripts/check-localization.mjs`, included in `scripts/test-phase2c.sh`, checks namespace/key parity, nonempty string values and interpolation-token parity. Its TypeScript AST scan rejects raw JSX text, literal accessible-label attributes and raw string JSX expressions outside a narrow exact-value allowlist. Other possible English literals are warnings for review, not proof of complete coverage or guaranteed errors. A passing static scan alone cannot establish Burmese linguistic quality, glyph rendering or all dynamically generated copy. Final execution results belong in `PHASE_2C_REPORT.md`; none are asserted here.

Catalog coverage includes home/auth, navigation, dashboard actions/dialogs, wizard/editor controls, validation, autosave/recovery/conflicts, empty/loading/error states and onboarding controls/accessibility labels for the implemented flows.

## Phase 2D media namespace

`media` is a seventh EN/MY namespace registered only with media surfaces through `src/lib/mediaLocale.ts`. It covers real transfer progress, speed/remaining time, resume/reselection/checksum errors, cancellation/quarantine accounting, quotas, file types, rename/remove/delete, native preview, unsupported codecs, loading/error/empty states and pagination. Existing namespace key counts above are the historical Phase 2C inventory; current totals are recorded by the executed checker in PHASE_2D_REPORT.

The wizard's source now refers to an uploaded asset, not a filename receipt. Public/dashboard/tour availability copy must distinguish live uploads/native preview from still-unavailable AI processing/rendering. User filenames and scripts remain untranslated. Locale changes preserve active controller/project/draft identity; no signed link or raw media is stored as a translation preference.

## Phase 3A processing status

The existing deferred `media` namespace now includes compact processing labels/actions/errors and verified metadata. Waiting, Processing, Completed, Failed, Cancelled, cancelling, Retry and Cancel are translated in English/Myanmar. Probe codec/container values and user media names remain technical/source data, not translated UI strings. Sequential authenticated polling is local to the media-library lifecycle and pauses when hidden; language changes preserve project identity, autosave and source selection. Browser evidence and current catalog parity counts are in PHASE_3A_REPORT; static key parity is not native-linguist certification.




## Phase 3B inspection labels

The deferred `media` namespace covers scene, frame, thumbnail, selected-audio-stream, waveform and proxy inspection controls, states and errors in English/Myanmar. User filenames, technical codecs, stream indexes, nullable offsets, numeric timestamps and backend error identifiers remain source/technical data; UI labels/actionable error copy must be localized. Media-relative microsecond timestamps display as seekable times without changing stored integers. Locale switching must preserve job/asset identity, selected stream/source and playback position where the browser permits, and never persist signed URLs or embed them in translations. Confirm parity, browser appearance and active-result behavior in Phase 3B verification record only after executed checks; Phase 3A parity does not certify new keys.

## Burmese typography and text handling

- Use the local Padauk Myanmar and Plus Jakarta Sans Latin WOFF2 fonts at 400/700. `src/design-tokens.css` selects Padauk first under `html:lang(my)`; both accompanying licenses in `public/fonts/` are SIL OFL 1.1. No remote font CDN is needed.
- Test Burmese glyph rendering in Chromium and Safari-class engines at all supported weights.
- Avoid fixed-height text controls for translated labels.
- Permit line wrapping in buttons, cards, tour popovers, and table cells where needed.
- Do not split Burmese text by spaces for word counts. Use grapheme/locale-aware counting or label the metric as characters when reliable word segmentation is unavailable.
- Preserve source text exactly for user scripts; translation output is a separate field.

## API and domain rules

Future generated artifacts must retain language metadata where it affects transcription, translation, voice or captions. These media services are outside Phase 2C. Existing project language selections remain persisted project state independent of the UI preference. API error codes remain stable across locales.

## Acceptance criteria

- Locale changes preserve URL, project ID, wizard step, selected options, and unsaved script text.
- A hard reload restores the selected locale.
- English and Burmese cover every user-visible state in the supported flows.
- Tooltips, validation, notifications, and system states are translated.
- Review both locales at 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740 for overlap, clipping and glyph coverage.
- Run key/interpolation parity and review English-literal warnings before merge; record actual results separately, without treating static parity as translation certification.

## Phase 3C processing labels

The `media` namespace gained a `pipeline` block covering: preset names and required-artifact disclosure, all seven run states, all eight stage states, all eleven stage names, run/stage/ETA/elapsed strings, cancel/retry/resume/retry-this-stage actions, all five processing-center filter labels plus its pagination and empty/loading states, manifest field labels (duration, scenes, artifacts, ready/blocked) and all seven future AI task names, and twenty sanitized pipeline error codes. `common.processing` and `workspace.processingCenter` name the new account-level view.

User filenames, project titles, codec names, stream indexes, artifact checksums and backend error identifiers remain source/technical data and are not translated. Numeric durations and percentages are locale-formatted; microsecond timestamps are converted to seconds for display only. No signed URL, object key or manifest artifact reference is embedded in a translation string. Myanmar copy is written for non-technical readers (for example "ဗီဒီယို ခွဲခြမ်းစစ်ဆေးရန်" for the analyze action) rather than literal technical transliteration.

Static parity is verified by `scripts/check-localization.mjs`; it proves key/interpolation parity, not native linguistic review. Browser-verified EN/MY behaviour and the parity count are recorded in PHASE_3C_REPORT.

## Phase 4B Transcript Studio

The `transcription` namespace supplies 92 matching EN/MY keys. Final parity check covers nine namespaces and 906 keys with zero errors and 19 English-literal warnings (mostly presentational fallback labels). Status notices store translation keys so an EN/MM switch updates them. Transcript dialogue is never translated by changing UI locale. All six viewports and saved edit/reload/language preservation were browser-checked; native-speaker review is still pending.
