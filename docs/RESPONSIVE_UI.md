# Responsive UI — Phase 2C

## Evidence and scope

This describes inspected source behavior, not a screenshot or browser-test result. Primary evidence: `src/index.css`, `src/design-tokens.css`, `src/components/ProjectDashboard.css`, `src/components/Workspace.css`, `Sidebar.tsx`, `Home.tsx`, and `auth/AuthLayout.tsx`. Final runtime measurements and screenshots belong in the parent verification report. CSS predictions below require runtime confirmation in both Myanmar (MY) and English (EN), including long titles and error states.

The public home, authentication/account forms, dashboard, persisted project wizard/editor, and welcome tour share white surfaces, cyan accents, local fonts and the original `/brand/david-logo.jpg` asset. Route components are lazy-loaded in `App.tsx`; a labeled loading skeleton is the Suspense fallback. Responsive presentation does not replace authentication, project APIs or draft autosave.

## Six required viewports

Sizes are CSS pixels; rows describe rules selected by viewport, not observed passes. Sidebar widths describe its initial state; the user toggle changes it.

| Viewport | Shell and public home | Dashboard | Editor and tour |
| --- | --- | --- | --- |
| 1440×900 | 208px labeled sidebar; two-column home hero with 48px page padding | Four tool columns; three project columns | Media / preview / inspector columns, timeline below; anchored tour popover |
| 1280×720 | 208px labeled sidebar; two-column home hero | Four tool columns; three project columns; short-height compaction and vertically scrollable dashboard apply | Three editor columns; anchored tour popover |
| 1024×768 | 78px icon rail; two-column home hero with 28px page padding | Four tool columns; two project columns; descriptions hidden at ≤1150px and compact height styling applies | Media / preview columns; inspector opens as an overlay; anchored tour popover |
| 768×800 | 78px icon rail; single-column home hero with 24px page padding; topbar welcome text hidden | Four tool columns; two project columns; search above view controls and wrapping filters | Four panel-selection buttons, one active panel; anchored tour popover |
| 390×844 | Sidebar hidden; fixed five-item bottom navigation; single-column home, 18px page padding | Two tool columns; one project column; dashboard can scroll, library minimum 360px | Single active editor panel; tour bottom sheet |
| 360×740 | Same mobile shell, safe-area allowance and wrapping topbar | Same mobile columns plus ≤740px height compaction; dashboard scrolling/library minimum preserved | Single panel; wizard two-column choices become one column at ≤380px; tour bottom sheet |

## Breakpoints and scrolling

- Shell: below 1280px the default sidebar becomes a rail; below 640px it is hidden and bottom navigation is shown. Desktop collapse produces a 76px rail; below 1280px the same state class instead expands the rail to the 208px labeled sidebar. This is current CSS behavior, not a claim that the toggle label semantics have been validated.
- Home: hero stacks below 900px; feature cards stack below 640px. On mobile the navigation's primary CTA is hidden, but the hero CTA remains. The feature anchor in navigation is hidden below 900px. Preview step labels can wrap.
- Dashboard: project columns change 3 → 2 at ≤1150px → 1 at ≤540px; tool columns change 4 → 2 at ≤540px. The base dashboard uses `overflow: hidden auto` and `grid-template-rows: max-content max-content max-content minmax(360px, 1fr)`; intrinsic sizing of the first three rows preserves their content height rather than allowing hero content to clip inside an auto-sized row. The library has `min-height: 360px` and its project list scrolls vertically. When available height is insufficient, dashboard internal scrolling preserves essential content instead of hiding the hero or tools. The former ≤640px/≤460px height rules that hid those sections have been removed. A tablet project-lifecycle check exposed a zero-height project list; the minimum library height is the correction, not a claim that final verification has passed. Project action menus become fixed panels at ≤540px width or ≤740px height.
- Editor: ≥1280px uses `200px / flexible / 260px` panels with a 210px timeline row. At 900–1279px the inspector is hidden until toggled and overlays the panels at up to 320px wide. Below 900px preview, media, inspector and timeline are selectable panels; inactive panels are hidden. Panels scroll internally. The toolbar and save-status toolbar wrap; long titles and file names can wrap.
- Wizard: the workspace container scrolls; step navigation wraps. Below 900px style choices become one column; paired choices remain two columns until ≤380px. A supplementary unavailable-feature aside appears only at the Tailwind `xl` breakpoint.
- Auth/account: a centered fluid form is capped at 430px with page padding; it does not use the authenticated sidebar/bottom navigation layout.
- Tour: at ≤640px it is a fixed bottom sheet, independently scrollable with `100dvh - 32px` maximum height and safe-area bottom padding. Above 640px its measured popover is at most 400px wide with 16px viewport margins. Note the tour's 640px boundary differs from the shell's 639px boundary.
- Phone project action menus sit above the fixed bottom navigation plus safe-area inset, with a bounded internal scroll height. This preserves access to trash/restore actions rather than allowing the bottom bar to intercept them.

The shell uses `100dvh`, flex/grid minimum sizes, and overflow containment. Bottom navigation reserves 72px plus the bottom safe area. These are implementation provisions, not proof of no clipping, no horizontal overflow, or unobscured focus under every browser/zoom/keyboard condition.

## Localization and review boundaries

MY is the initial locale absent a saved choice; EN is supported with English fallback. `html[lang=my]` selects Padauk, increases body line height and removes letter spacing; Myanmar dashboard headings also use taller line height. Local Plus Jakarta Sans and Padauk WOFF2 files use `font-display: swap`. Language switching keeps mounted project state rather than navigating to a new project.

Final review should cover all six sizes in both languages: home/auth/dashboard/wizard/editor; short and long project names; open project menus; errors and recovery notices; tour at every step; panel switching; keyboard focus; safe areas and software-keyboard interaction. No responsive screenshot, automated check, or pass/fail result is asserted here. Media upload, rendering, AI and export processing remain unavailable in Phase 2C.
