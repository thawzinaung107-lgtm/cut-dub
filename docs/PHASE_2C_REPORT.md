# Phase 2C — Localization, Responsive UI & Premium Experience

## Scope and checkpoint

Branch: `feat/phase-2c-localization-ui`. Started from approved Phase 2B report checkpoint `eccfc268` and implementation checkpoint `9290ef0b`. Phase 2C implementation: `24d5d8901838a4c2089ec73cf4153b24161663e0`; tour focus correction: `d710958b097f97a9643f22f37713e4d8bee831ee`. The documentation commit is recorded in the delivery response rather than attempting a self-referential hash.

Final mobile menu correction: `043ad2d45db91b3f6fdb8a4520484e3201bcc0d9`. Its delivery build also contains the focus correction above.

Phase 2C changes presentation, localization, account preferences and onboarding. Existing authentication, private projects, revision-safe autosave, revision history and recovery remain real. No object storage, media uploads, FFmpeg, Redis/BullMQ, Remotion, AI-provider integration, billing or production deployment was started. Port 5180 and its `dist/` were not replaced. Review and verification use distinct loopback ports and isolated databases; no existing environment file was overwritten.

## Implemented behavior

- i18next/react-i18next catalogs in six namespaces: common, home, auth, projects, workspace and tour. **355 English keys with matching Myanmar keys**. Myanmar is initial default absent a preference; signed-out selection is local, authenticated selection is stored in the existing PostgreSQL preferences table.
- Locale changes update the mounted interface, not the route or project. User project titles, scripts and source filenames remain unchanged. API error codes map to localized UI copy. English fallback and static parity/interpolation/English-literal checks are explicit, not a claim of certified linguistic quality.
- Original AI Tools by David logo (`public/brand/david-logo.jpg`), not a new drawing. SHA-256 equals the existing original asset: `e667a7338dc7033c8e92144ab56f578985e95c4946b5532970ccb779a724cf3e`. White/cyan/ink tokens; local Plus Jakarta Sans and Padauk WOFF2 regular/bold with OFL notices, swap loading and Myanmar line-height/letter-spacing rules.
- Compact bilingual public home with sign-in/get-started actions, product illustration, recap/subtitle/voice feature explanations and explicit unavailable-processing notices. No customer counts, testimonials, fake video playback or generated media claims.
- Version-1 four-step onboarding: Create with AI → Projects → Video Editor → Export. `WelcomeTourProvider`, `TourOverlay`, `TourSpotlight`, `TourPopover` and `TourControls` target actual controls/explanation, dim the background, support next/back/skip/finish/replay, language switching, keyboard arrows and native modal focus behavior. Desktop popovers/mobile sheet, reduced motion, missing-target messaging and persisted account completion. Export is clearly unavailable. Escape requests persisted Skip; an offline completion failure remains visible with Retry.
- Responsive sidebar/rail/mobile bottom navigation, single-panel mobile editor, tablet inspector overlay, independently scrolling editor panels, wrapping actions and native revision dialogs. Dashboard uses intrinsic first-three grid rows, a minimum 360px library and panel scrolling when available height is insufficient; no essential hero/tool content is hidden merely to fit a viewport.
- Lazy home/auth/dashboard/project-workspace routes and localized loading skeletons; shared project Zod validation is deferred away from public home. Wizard/editor remain together within the persisted project route. Existing draft single-flight save queue and revision conflict contract are retained.
- Authenticated GET/PATCH `/api/v1/preferences`: strict small payload, session ownership, CSRF on writes and column-scoped atomic upsert. Locale/tour updates cannot mass-assign another account or overwrite project/profile data. Migration `0002_welcome_tour_preferences.sql` is additive and was applied only to selected isolated databases.

## Verification evidence available at report preparation

| Check | Observed result |
| --- | --- |
| Localization AST/catalog check | 6 namespaces, 355 matching EN/MY keys, 0 errors, 0 English-literal warnings |
| Frontend TypeScript | `npx tsc -b` passed |
| Server TypeScript | `npm run typecheck:server` passed |
| Isolated API integration | **21/21 passed**: 5 authentication, 10 project, 6 preference tests |
| Production frontend build | Passed; output outside `dist/`. Upstream Zod pure-annotation warnings remain; no large-chunk warning in the observed final builds |
| Production dashboard smoke | Real account registration/email verification/login, persisted preference/tour, project creation and responsive captures exercised against API at 3004 |
| Production responsive geometry | Desktop, tablet portrait, mobile, small mobile in EN/MY: no horizontal document overflow; hero scroll height equals client height; project-list usable height 105–139px in the captured cases |
| Production fonts | All four WOFF2 resources local; Padauk check succeeds after font readiness; no external font requests in performance runs |
| Production browser exceptions | No uncaught JavaScript exceptions in the observed responsive account/project smoke |
| Signed-out console | Expected `/auth/me` 401 emits one resource-console message in controlled runs; not reported as zero console errors |

Final acceptance: **42/42 unique scenario/viewport combinations have passing production-artifact executions**, assembled from completed runs and targeted reruns after fixes, not one uninterrupted suite. Desktop/laptop/landscape tablet completed all seven scenarios on the earlier immutable build; their tour scenario was rerun with final Help-focus assertion. Portrait tablet completed all seven on the focus-corrected artifact. Both phone sizes completed all seven on the final menu-corrected delivery artifact. Earlier failures and the deliberately cancelled partial run are not counted as passes. Browser testing uses `_e2e_test`; API uses a separate `_test` database. Fixture cleanup is confined to explicitly selected test databases; no customer records were purged.

| Viewport | Size | Unique scenarios passed |
| --- | --- | ---: |
| desktop | 1440×900 | 7 |
| laptop | 1280×720 | 7 |
| tablet-landscape | 1024×768 | 7 |
| tablet portrait | 768×800 | 7 |
| mobile | 390×844 | 7 |
| small mobile | 360×740 | 7 |

Each viewport exercised project lifecycle/wizard-editor persistence; save failure/retry/offline recovery/concurrent tabs; duplicate/delayed-request races; logout return and cross-account recovery privacy; bilingual public home/fonts/reduced motion; tour navigation/completion/replay/language/server preference/focus; and unsaved wizard/editor language preservation/native history-dialog keyboard interaction/mobile panel navigation/200% CSS zoom. Final tour focus assertion passed at all six sizes. Additional throwaway final-build smoke passed failure/retry/missing-target/Escape semantics. Twelve required docs and their two local Markdown links were readable/resolved.

### Failures found and corrected

1. Dashboard export notice had introduced an extra grid child, causing tools/library overlap. Moved it inside the hero, restoring the four-row contract; added section-overlap assertions.
2. Strict Mode consumed the saved project-return path twice after sign-in, returning the user to the dashboard. Added a one-shot ref guard; the logout/return regression subsequently passed in the observed desktop/laptop runs.
3. Tablet project cards had an effectively zero-height list under the fixed workspace layout. Preserved a minimum library/list area and made the dashboard itself scroll. Intrinsic `max-content` upper rows also prevent hero clipping. Tests now assert hero content fit and a ≥100px list area.
4. Narrow contrast calculation found older small dashboard grays below 4.5:1 on white. Hints/descriptions/dates/placeholders/action text were switched to `--text-secondary` (#525b65; 6.90:1 on white). Other measured pairs: #111/white 18.88:1; #111/cyan 10.48:1; error/white 7.95:1. This is not a whole-app WCAG audit.
5. An API run used a nonexistent isolated database name and failed before behavior was tested. Created that separate database, migrated/seeded it, then obtained 21/21 passing tests.
6. Development browser runs were interrupted during navigation/retry while builds/source changes ran. Final acceptance uses `CAPDUB_E2E_BUILD` to serve an immutable compiled artifact, with fresh API/frontend processes per scenario to avoid carrying the API's per-IP rate-limit state across tests. Failed preliminary attempts remain evidence, not silently counted as success.
7. A final failed-completion/Retry smoke found focus restoration attempted while the modal background was still inert. Moved restoration to a post-removal effect and added an assertion that completion returns focus to Help. Corrected final mobile smoke passed modal focus containment, failed completion remaining open, Retry persistence/focus return, missing project-target messaging and Escape completion/focus return.
8. Phone lifecycle testing found the fixed project-action sheet overlapped the fixed bottom navigation, blocking Move to trash. The phone menu now sits above `--bottom-nav-height` plus the safe-area inset with a bounded scrollable maximum height. This corrects access to the real destructive-action confirmation rather than bypassing it in tests.

## Figma status

The supplied CineFlow reference was opened in a real browser. Layer inventory includes premium home, dashboard, wizard, desktop/mobile editor, subtitle/voice/thumbnail, Myanmar screens, six-size responsive specifications, tour variants and component-library layers. The unsigned viewer does not expose complete inspect geometry/token export. Source mapping and visual review are documented in `FIGMA_IMPLEMENTATION_MAP.md`; **no pixel-perfect parity or numeric visual-difference claim**. Studio links create real typed projects with configuration UI, not separate fully functional media-processing tools matching every Figma screen.

## Screenshots and actual inspection

Evidence root: `/tmp/capdub-phase2c-evidence/` (ephemeral VPS artifacts, not committed generated binaries).
- Final contrast-corrected artifact captures are under `final-review/`: desktop/tablet/mobile dashboard and editor in both EN/MY. Inspected the Myanmar mobile editor, English tablet editor, Myanmar desktop dashboard and English mobile dashboard PNGs. The final-build scenario observed the expected muted text color `rgb(82, 91, 101)` in all six dashboard language/size combinations and no uncaught exceptions.
- Also captured and inspected `final-review/mobile-tour-en.png` and `mobile-tour-my.png` on the final focus-corrected artifact: actual create control highlighted, readable bottom-sheet content and reachable next/back/skip controls in both languages.

- `screenshots/<viewport>-<surface>-<language>.png`: automated captures; viewports desktop/laptop/tablet-landscape/tablet/mobile/small-mobile, surfaces home/dashboard/wizard/editor/tour, languages en/my. A file's existence alone is not a claim that it was inspected.
- Captured and inspected `final-review/mobile-project-menu-en.png`: all actions, including Move to trash, are visible above the bottom bar. Measured menu bottom 756px versus navigation top 772px at 390×844.
- `production-review/desktop-dashboard-{en,my}.png`, `tablet-dashboard-{en,my}.png`, `mobile-dashboard-{en,my}.png`, `small-mobile-dashboard-{en,my}.png`: actual production-build account smoke, before the last text-contrast-only correction.
- Inspected production PNGs: Myanmar desktop, English tablet, Myanmar mobile; additionally inspected earlier desktop Myanmar home/editor, English tour, and laptop Myanmar dashboard/editor. Final automated screen inspection is recorded with the final test outcomes. Some full-frame WebKit captures returned black while DOM geometry was live; that tool inconsistency was reported and those captures are not visual proof. Cropped dashboard capture and Chromium PNGs were used instead.

## Performance and resources

See `PERFORMANCE_REPORT.md` for evidence and controlled conditions. Production-to-production: initial route JS 384.764 → 329.527 KB decoded (−14.4%); total JS 384.764 → 498.401 KB (+29.5%). The historical 632.364 KB warning included development output and is not a like-for-like production baseline. More localization/onboarding functionality increases total payload even though route splitting reduces the initial route. Local font requests increase resource count. Paint observations are mixed; no general speedup or artificial score claimed.

VPS observation during verification: 4 vCPUs, 7,941 MiB RAM, 4,638 MiB available, no swap, 76 GiB available disk; load 3.02/2.26/2.73 during concurrent checks. Snapshot only, not sustained throughput sizing or production capacity certification.

## Security, retention and limitations

- Recovery remains scoped by user/project, offered only after an authorized project load; server ownership/CSRF/revision controls remain authoritative. Seven-day recovery expiration is lazy; save/discard removes the relevant entry. Logout preserves recovery. Local data includes sensitive script text/settings/filenames but no raw media, passwords or session tokens.
- Browser-profile users, developer tools, extensions and same-origin malicious scripts can inspect browser storage. Scoping is not encryption and encryption alone would not solve same-origin XSS. Do not treat recovery as a durable backup.
- Proposed bounded retention: 90-day project activity, at least 30-day idempotency replay retention **only after** defining a bounded client retry/expired-key contract. No purge/cleanup was enabled and no existing records were deleted to enforce a new policy. Details in ARCHITECTURE.
- WCAG 2.2 AA is a target, not certification. Keyboard/native-dialog checks cover specific interactions; no screen-reader lab, forced-colors audit, full contrast inventory, physical mobile virtual-keyboard test or 400% reflow certification. Some compact controls are below 44px; see ACCESSIBILITY for source-level limits. The 200% automated scenario uses CSS zoom, not a physical-device or browser-UI zoom certification.
- Native Myanmar wording is implemented; specialist linguistic review remains advisable. Font loading plus inspected shaping does not establish every Unicode sequence or operating system.
- APIs/providers/storage/rendering and studio processing are unavailable by design, clearly labeled, and require approval for a later phase.

## Safely reviewing the integrated build

The current review frontend is loopback **5192**, serving `/tmp/capdub-phase2c-delivery-build` and proxying same-origin API/health to loopback **3004**, backed by isolated `capdub_phase2c_test`. It does not use or overwrite port 5180. Review services are temporary session-owned processes, not a production deployment or persistent system unit.

From your local machine:

```sh
ssh -N -L 5192:127.0.0.1:5192 root@169.58.100.91
```

Open `http://127.0.0.1:5192/` in that tunneled browser. Start with a fresh browser profile to see the Myanmar default. Create a test account, then read only its captured verification message on the VPS under `/root/projects/cap-dub/tmp/capdub-phase2c-review-mail/`; the current FileMailer joins MAIL_DIR to the project cwd, including when the supplied directory begins with `/tmp`. Open the message's 5192 verification link through the same tunnel, then sign in. No real email is sent by this review environment. Do not publish verification tokens or file-mail directories. New review launches should use a relative ignored path such as `MAIL_DIR=var/phase2c-mail`.

Inspect first-visit tour, switching EN/MM mid-tour, Skip/Finish/Help replay, project create/rename/duplicate/archive/trash/restore, script autosave, reload, editor settings, revision history and mobile panels. The file selector stores metadata only; it does not upload bytes. Independent review addresses, API settings and environment commands must not be copied into production.

## Rollback and approval gate

Stop only the session-owned Phase 2C review frontend/API. Run the approved Phase 2B application from `eccfc268` (or implementation `9290ef0b`) in a separate checkout/output and isolated environment. Do not reset this working tree, replace the unrelated 5180 preview, drop databases, remove additive columns/tables, delete project/recovery records, change Caddy or prune Docker. Keep additive preference schema/data; older code ignores the extra columns. Back up the specifically selected database before any separately approved schema removal. No destructive down migration is supplied.

Phase 2D and all storage/media/worker/AI/billing/deployment work require new approval.
