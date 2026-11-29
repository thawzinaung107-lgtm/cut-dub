# Accessibility — Phase 2C

## Target, not certification

The product targets **WCAG 2.2 Level AA** for the implemented Phase 2C experience. This is an engineering target, **not a conformance declaration, certification, independent audit, or claim that automated/manual checks passed**. Source provisions are listed below; runtime, contrast, zoom and assistive-technology results must be reported separately by final verification. Unsupported media/AI/rendering/export features are not made available by accessible styling.

## Source-backed provisions

| Area | Inspected implementation |
| --- | --- |
| Language and typography | `src/lib/i18n.ts` initializes MY absent a saved locale, supports MY/EN and uses EN fallback. `App.tsx` updates document language. Local Plus Jakarta Sans/Padauk fonts use swap loading; Myanmar has taller line-height and normal letter spacing in `design-tokens.css`/`index.css`. |
| Navigation | Authenticated shell has a visible-on-focus skip link to focusable `main#main-content`. Sidebar uses navigation buttons and active `aria-current`; mobile navigation has text labels. Icon-only dashboard buttons have translated accessible labels. |
| Forms | Auth fields wrap native inputs in labels and provide appropriate email/password autocomplete. Wizard/editor use labels, selects, checkboxes and ranges. Rename uses an explicit label, invalid state and error description. |
| Keyboard and focus | Shared controls have visible `:focus-visible` rules; native controls remain keyboard operated. Shared, dashboard, history and tour dialogs use `showModal()`. Shared/history dialogs restore prior focus; dashboard dialogs and tour implement their own focus handling. |
| Feedback | Loading skeletons/statuses, save status and toast use status semantics. Auth/project/preference/recovery/conflict failures use alerts. Dashboard loading/card operations use `aria-busy`, and action announcements use a polite live region. |
| Selected state | Language choices and wizard/editor choices expose pressed state; wizard current step uses `aria-current="step"`. Mobile editor panel buttons expose `aria-controls` and `aria-pressed`; they are buttons, not an ARIA tablist requiring tab-specific keyboard behavior. |
| Motion | Global reduced-motion rules suppress transitions/animation durations; tour rules explicitly suppress motion; dashboard spinner becomes static. |
| Touch and layout | Shared primary/secondary controls and workspace buttons have 44px minimum heights. Bottom navigation buttons have at least 56px height. Responsive wrapping, internal panel scrolling and safe-area padding are implemented. These are not universal 44×44 guarantees. |
| Decoration | Decorative SVGs, timeline tracks and spotlight graphics are hidden from accessibility APIs; original logo images have alternative text. |

Evidence: `src/App.tsx`, `components/{Sidebar,LanguageSwitch,Dashboard,ProjectWorkspace,Wizard,Editor,Home}.tsx`, `components/ui/Controls.tsx`, `components/auth/*`, `components/tour/*`, and their associated styles.

The dashboard preserves essential hero/tool content when height is constrained: its base `overflow: hidden auto`, first three grid rows sized `max-content`, final row `minmax(360px, 1fr)` and library `min-height: 360px` allow internal scrolling rather than hiding sections at short heights. Intrinsic row sizing avoids shrinking the hero row around its content. The minimum library height corrects a zero-height project-list issue observed during the parent's tablet project-lifecycle check. This records the reported issue and implementation correction, not a final verification pass. Keyboard access and unobscured focus across the dashboard and nested project-list scroll areas still require final review.

## Welcome tour details and limits

The tour is a named/described native modal dialog. It announces progress politely, offers Back/Next/Skip/Finish, and handles left/right arrows. Escape is deliberately **persisted Skip**: it saves completion and closes only after success. An offline/failed completion keeps the modal open with Retry, including after Escape; assess the usability of this behavior in keyboard review. Browser modal behavior, initial focus placement, focus containment and restoration require actual testing. Successful completion explicitly returns focus only if the captured element still exists.

Missing targets have explanatory text rather than silently advancing or navigating. The highlighted target remains background content, not a clickable tour action. At phone sizes the popover is a scrollable bottom sheet, so all controls should be reachable by scrolling rather than assumed to fit without scrolling. See [WELCOME_TOUR.md](WELCOME_TOUR.md).

## Known source-level limitations / unverified risks

- A narrow sRGB contrast calculation measured #111/white at 18.88:1, #525b65/white at 6.90:1, #111/brand-cyan at 10.48:1 and #a11616/white at 7.95:1. Older dashboard #8b8e94 and #92969b text measured 3.28:1 and 2.98:1 on white; the affected hints, descriptions, dates, placeholders and action labels now use `--text-secondary`. This does not establish whole-app contrast compliance; inspect actual composited backgrounds and remaining controls.
- Minimum target sizing is not uniform: the general language switch is 40px high, dashboard search is 33–34px high, some project action/menu controls are smaller, and the auth locale select has no explicit 44px minimum. WCAG target-size evaluation also depends on spacing and exceptions; this source review does not assign a pass/fail.
- Auth validation uses a form-level alert rather than per-input `aria-invalid`/error associations. Hints are visually adjacent but not explicitly connected through `aria-describedby`. The email-verification branch displays status text without the same alert/status treatment as other auth forms.
- Collapsed sidebar text is CSS-hidden; buttons retain `title`, but that must not be treated as a verified robust accessible name/tooltip on all browsers. At intermediate widths the collapse class expands the rail while the label follows the local collapsed state; review naming against actual action.
- The generic tooltip component appears on hover/focus-within and has `role="tooltip"`, but does not itself associate a trigger via `aria-describedby` or implement Escape dismissal. Do not infer complete tooltip accessibility merely from the reusable component existing.
- Bottom navigation does not receive active-route state. Public home/auth/account layouts do not include the authenticated shell skip-link pattern. Route transitions do not establish a general focus-to-heading policy.
- Screen-reader announcement timing, high-contrast/forced-colors behavior, browser zoom/reflow, mobile software keyboard and focus visibility within nested scroll areas remain runtime verification work. Local font declarations do not prove complete shaping or font-load success.

## Required verification matrix (not recorded results)

Review **1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740** in both MY and EN. Include home, auth/account, dashboard, project wizard/editor, recovery/conflict/error states and all tour steps. Test keyboard-only navigation, visible/unobscured focus, modal boundaries and focus return, form labels/errors, live announcements, panel selection, unavailable controls, long strings and scrolling at compact heights. Permit panel scrolling to fit Myanmar content; do not equate scrollability with failure or assert universal no-scrolling layouts.

Also assess 200% text zoom, 400%/320-CSS-pixel reflow as applicable, reduced motion, touch target spacing and at least one desktop and mobile screen-reader/browser combination. The six fixed viewport checks alone cannot establish WCAG conformance. Findings and actual checks belong in the parent's final reports; this document makes no screenshot/test pass claim.
