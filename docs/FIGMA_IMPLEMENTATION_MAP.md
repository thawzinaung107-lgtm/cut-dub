# Figma implementation map — Phase 2C

## Reference and evidence boundary

Reference: the **CineFlow** Figma browser design supplied to the parent, root node `29-2`. The parent accessed the live layer/text inventory and earlier visual comparisons/screenshots were reviewed. The unsigned browser view says to sign up to inspect. The inventory is real reference evidence; it is **not** a machine-readable component specification, numeric geometry measurement, token export, or proof of implementation parity. This worker inspected repository source, not the parent's browser screenshots. No pixel-perfect claim, screenshot-pass claim, or numeric visual-difference score is made here.

The reference inventory includes: `23 Premium Home Cover`; `16 Myanmar dashboard`; `17/18 Myanmar Create`; `03 desktop` / `05 mobile editor`; `06/20 subtitle`; `07/21 voice`; `08 thumbnail`; `13 laptop dashboard`; `09 tablet`; `12 small mobile`; `15 responsive behavior specs`; `19 localization rules`; tours `24/25/26` and steps `28/31`; Button, Input, Language Switch, Nav, Project Card, Status Badge and Dialog components; and the original logo source. These names identify comparison areas, not a claim that every reference screen is implemented as a separate functional route.

## Area-to-source map

| Reference area / layers | Current implementation evidence | Comparison boundary |
| --- | --- | --- |
| Premium home cover (23) | `Home.tsx`, home selectors in `index.css`: brand/navigation, two-column hero on desktop, CTA pair, illustrative document preview, feature sections/footer | Original logo, local fonts, light surfaces/cyan accent are source facts. Exact reference spacing, crop, typography metrics and geometry are not measured here. The preview is illustrative, not a playable media editor. |
| Myanmar dashboard (16); laptop/tablet/small mobile (13/09/12) | `Dashboard.tsx`, `ProjectDashboard.css`, shell in `App.tsx`/`Sidebar.tsx`: hero, create/editor actions, tools, searchable/filterable project library, cards, pagination and rename/delete dialogs | Dashboard is connected to real account-scoped project operations, not static reference cards. Source includes responsive column changes and compact-height scrolling; actual overlap/fit is for final parent screenshots. Decorative hero art and the synthetic D mark are hidden by shared overrides. |
| Myanmar Create (17/18) | `Wizard.tsx`, `Workspace.css`: source, script, voice, style and review steps backed by draft updates | Five-step project wizard is distinct from four-step welcome tour. Selected local file metadata may be saved; file bytes are not uploaded or processed. Voice/style choices are draft settings, not AI generation. |
| Desktop/mobile editor (03/05) | `Editor.tsx`, `ProjectWorkspace.tsx`, `Workspace.css`: media list, preview canvas, inspector fields, timeline/zoom; save/revision/recovery toolbar | Desktop three-panel layout becomes overlay inspector at intermediate widths and selectable panels below 900px. Timeline and canvas are state/configuration UI, not media playback/rendering. Autosave remains real via the existing draft hook. |
| Subtitle (06/20), voice (07/21), thumbnail (08) | `Sidebar.tsx`, `App.tsx` project-type mapping; dashboard project-type cards; wizard/editor configuration | Navigation creates corresponding project types through the project API. Phase 2C does not establish separate fully functional subtitle/voice/thumbnail production tools or rendering pipelines matching all reference screens. |
| Responsive behavior (15) | `index.css`, `ProjectDashboard.css`, `Workspace.css`, `tour.css` | Implementation has explicit shell/dashboard/editor/tour breakpoints. The reference layer name does not by itself prove exact breakpoint parity. See the six-size source-derived matrix in [RESPONSIVE_UI.md](RESPONSIVE_UI.md). |
| Localization rules (19) | `lib/i18n.ts`, `locales/{my,en}`, locale modules, `design-tokens.css`, document-language handling in `App.tsx` | MY default, EN support, Padauk and Myanmar line-height/letter-spacing adaptations are implemented. Reference copy completeness, line breaks, baseline alignment and font shaping need live review. |
| Welcome tours (24/25/26; steps 28/31) | `components/tour/*`, locale tour JSON, preferences API | Exactly four implemented steps: create → projects → editor → export. Native modal, desktop popover/mobile sheet, account-persisted completion and replay are implemented. No assertion of one-to-one reference step count or measured callout placement. |
| Original logo | `/brand/david-logo.jpg` referenced by `BrandMark`, home and auth layout | Actual original asset is used, rather than a newly invented logo. Reference-specific crop/dimensions are not asserted identical; auth uses a cropped thumbnail while the shared BrandMark uses contain. |

## Component map

| Reference component | Source counterpart and limits |
| --- | --- |
| Button | `components/ui/Controls.tsx` Button with primary/secondary/quiet variants; dashboard also retains its existing `pd-*` controls and workspace uses project classes. A shared visual vocabulary exists, not a claim every button is one React component. |
| Input | Shared Input, Select and Field plus labeled native controls in auth/dashboard/wizard/editor. Validation behavior differs by form. |
| Language Switch | `LanguageSwitch.tsx`, auth locale select and tour locale buttons. Shared i18next state; signed-in server preference save and local remembered choice. |
| Nav | `Sidebar.tsx` Sidebar/BottomNavigation and app topbar; icon rail, labeled sidebar and mobile bottom bar variants. |
| Project Card | Dashboard project articles with open button, status and native details/summary action menu; API-backed metadata, not rendered video thumbnails. |
| Status Badge | Shared StatusBadge and dashboard status classes; workspace live autosave status is separate. |
| Dialog | Shared native Dialog; dedicated dashboard rename/delete, revision-history and tour native dialogs. Specific focus/error handling belongs to each implementation. |

## Visual system and final comparison checklist

`design-tokens.css` defines white/ink/cyan surfaces, muted/border/status colors, type, spacing, radii, shadows and motion values. Fonts are served locally (Plus Jakarta Sans and Padauk, regular/bold, swap loading). These are implementation values, **not extracted Figma tokens**. Existing dedicated CSS remains for dashboard/workspace/tour. The light interface does not imply a complete theme system.

Final parent comparison should cover **1440×900, 1280×720, 1024×768, 768×800, 390×844, 360×740** in MY and EN: shell proportions, home hierarchy, dashboard card/grid density, wizard wrapping, editor panel selection/scrolling, logo treatment, text shaping and tour callout/sheet placement. Compact-height panels may scroll to fit Myanmar; universal no-scrolling or exact screenshot equality is not the goal claimed here. The source map is verified by inspection; geometric fidelity, screenshot outcomes and automated checks remain separate evidence in final reports. Upload/storage pipelines, FFmpeg/queues/Remotion, AI, billing and deployment are outside Phase 2C.
