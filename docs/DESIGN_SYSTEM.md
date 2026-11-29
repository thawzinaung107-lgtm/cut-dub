# Cap & Dub Design System

## Design intent

Cap & Dub should remain a restrained, premium creative workspace: generous white space, strong black typography, light-blue moments for creation and progress, and dense but calm editor panels. The design system formalizes the existing visual direction instead of introducing a new theme.

## Phase 2C implementation record — 2026-11-27

Source evidence: `src/design-tokens.css`, `src/index.css`, `src/components/ui/Controls.tsx`, and `src/components/Workspace.css`. This describes implementation, not completed accessibility certification or measured visual acceptance; final execution evidence belongs in `PHASE_2C_REPORT.md` and `PERFORMANCE_REPORT.md`.

The actual original “AI Tools By David” logo is served from `/brand/david-logo.jpg`, used by the public home, shell and auth surfaces; it is not a generated replacement or text monogram. Preserve the asset's proportions with containment rather than stretching.


## Brand proportions and core tokens

The target palette is approximately 60% white, 20% light blue, and 20% black/neutral content. The percentage is a visual balance target, not a strict per-screen calculation.

```css
:root {
  --color-white: #ffffff;
  --color-ink: #111111;
  --color-brand: #55cff7;
  --color-brand-soft: #e9f9ff;
  --color-text-muted: #525b65;
  --color-border: #d9e0e5;
  --color-surface-muted: #f5f7f8;
  --color-error: #a11616;
  --color-success: #17623c;
  --color-warning: #805100;
}
```

`src/design-tokens.css` is the implemented source of truth, including semantic surface/text aliases, spacing, type scale, radii, shadows and motion durations. The excerpt above is not a second independent token definition.

## Typography

- Locally served Plus Jakarta Sans Latin and Padauk Myanmar WOFF2 files provide weights 400 and 700, with `font-display: swap`; no remote font service is required.
- Font licenses ship as `public/fonts/Plus-Jakarta-Sans-LICENSE.txt` and `public/fonts/Padauk-LICENSE.txt`, both SIL Open Font License 1.1. Preserve copyright/license notices with redistribution.
- `html:lang(my)` selects Padauk first, normalizes letter spacing and uses a 1.75 body line height; English uses Plus Jakarta Sans first and 1.6. Mixed-script fallbacks remain available.
- Body defaults to 14px; type tokens range from 12px to 28px. Allow translated text to wrap instead of forcing English-sized fixed labels.

## Spacing and geometry

Use a 4px base unit with common values 4, 8, 12, 16, 20, 24, 32, and 40px. Preserve current compact card radii at 8-16px; editor controls should generally be 6-10px. Keep focus rings visible outside the border.

- Desktop sidebar: 208px expanded; below 1280px, 78px compact with a user expansion control; below 640px, bottom navigation replaces it.
- Primary content: `min-width: 0` and a constrained readable max width on dashboard surfaces.
- Editor: fixed toolbar heights, independently scrollable media/inspector/timeline panels, and a preview region with stable aspect ratio.
- Avoid page-level scroll for the editor. Allow horizontal timeline scroll and vertical panel scroll intentionally.

## Component rules

Implemented reusable controls are `Button` (primary/secondary/quiet), `Input`, `Select`, `Field`, `StatusBadge`, `Toast`, `Skeleton`, `EmptyState`, `ErrorState`, `Tooltip`, and native `Dialog`. Buttons/inputs use 44px minimum heights; status/toast semantics, visible focus and native modal focus containment support accessible interaction. These primitives are not a claim that every legacy element has been replaced.


### Buttons

Primary actions use black or brand blue with a clear hover, pressed, disabled, and loading state. Secondary actions use white with a border. Icon-only actions need a tooltip and accessible name. Use familiar icons from the selected icon library rather than text glyphs such as `▶`, `◌`, or `▣`.

### Inputs

Every input needs a visible label or accessible name, validation state, help text where needed, and a focus ring. Phase 2C source selection records metadata only: it does not upload bytes or show real upload progress. Upload limits/progress and Burmese grapheme-aware product limits remain requirements for their approved future slice.

### Cards and panels

Cards are for repeated items, modal surfaces, and genuinely framed tools. Do not place page sections inside nested decorative cards. Use full-width bands for dashboard hero and section structure.

### Feedback

Use localized inline errors for field-level issues, toasts for short-lived success/status messages, banners for persistent job failures, and dialogs only for destructive confirmation. Loading states preserve layout dimensions.

## Responsive behavior

| Viewport | Layout policy |
|---|---|
| Desktop 1280px+ | Expanded sidebar and three editor regions |
| Laptop 900–1279px | Compact shell; media/preview columns with inspector overlay toggle |
| Tablet 640–899px | Compact shell; explicit preview/media/inspector/timeline panel tabs |
| Mobile under 640px | Bottom navigation and one selected editor panel; intentional timeline scrolling |

Review targets are 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740 in both locales. These are test targets, not assertions that every viewport has passed. The editor uses bounded flex regions and internal scrolling, not simultaneous fixed mobile sidebars.

## Accessibility requirements

- WCAG 2.2 AA target for text and controls.
- Keyboard order follows visual workflow.
- `:focus-visible` is always visible against white and blue surfaces.
- Dialogs trap focus and restore it on close.
- Progress and job states use live regions without excessive announcements.
- Reduced-motion preference disables nonessential transitions and spotlight animation.
- Do not rely on color alone for selected, error, or completed states.
- Use semantic headings, lists, buttons, labels, and landmarks.

## Visual QA checklist

- Check dashboard, wizard, editor, tour, empty, loading, error, and completed states at desktop, laptop, tablet, and mobile widths.
- Check English and Burmese text wrapping, mixed-script font fallback, and control height.
- Check contrast and focus ring visibility.
- Check no content overlaps and no control changes size during loading.
- Compare against Figma after the design file is accessible; record deviations by component and viewport.
