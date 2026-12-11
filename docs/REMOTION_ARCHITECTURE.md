# Cap & Dub Remotion Architecture

## Implemented Phase 5 contract (2026-12-10)

The sections below originally described a broader blueprint. The delivered implementation is intentionally narrower and takes precedence where paths or behavior differ:

- `shared/composition.ts` defines strict `phase5-v1` documents: contiguous video clips, contain/cover fit, source start frames, measured voice version, independent original/narration volumes, ordered non-overlapping captions, four 720p/1080p presets, 30 FPS H.264/AAC MP4. Maximum timeline is 108,000 frames (one hour), 200 clips and 1,000 caption cues.
- `packages/video-composition/src/Composition.tsx` is the shared composition. `src/components/CompositionPlayer.tsx` uses it in Remotion Player; `packages/video-composition/src/index.tsx` registers the same component for server rendering. Player code is loaded lazily.
- `server/render/service.ts` saves immutable composition revisions with source key/ETag/size/checksum snapshots. Preview and rendering use that saved snapshot. Unsaved edits must be saved before export; the preview explicitly identifies its saved revision.
- `server/render/engine.ts` copies pinned private inputs into a per-attempt workspace, checks their bytes, serves only those paths and packaged fonts through a temporary loopback HTTP server, renders, probes and uploads. Original media checksums are base64 MD5; voice artifact checksums are hexadecimal SHA-256. Video URLs are resolved by the server and cannot be supplied in a composition document.
- Both Myanmar and Latin Padauk 400 WOFF2 subsets are loaded with an explicit Remotion font-load gate. The output manifest records both SHA-256 checksums. The package's SIL OFL licenses remain in `node_modules/@fontsource/padauk/LICENSE` and must accompany redistribution.
- `server/render/worker.ts` and `cleanup.ts` manage durable execution, fenced quota publication and orphan cleanup. Completed output stays retained while its project exists, including restorable trash. Hard-removed project/job outputs are deleted asynchronously and their charged bytes are released.

See `PHASE_5F_REPORT.md` for executed results and `RENDER_WORKER.md` for deployment prerequisites and limitations. Automatic cuts, transitions, graphics, ducking, proxies for composition preview and an arbitrary multi-layer editor are not implemented by Phase 5.

## Boundary

React owns the SaaS workspace: navigation, forms, project state, localization, auth, uploads, job status, editor controls, and responsive layout. Remotion owns deterministic, frame-based video compositions that can be previewed and rendered from the same serializable input.

Do not use Remotion as the general application animation system. Use CSS transitions for simple UI state changes and Motion only where interaction choreography or layout animation needs it. Use Remotion for video frames, captions, transitions, timed overlays, audio/video layers, and renderable motion graphics.

## Original package-layout blueprint

```text
packages/video-composition/
  src/CompositionRoot.tsx
  src/compositions/MovieRecap.tsx
  src/layers/VideoLayer.tsx
  src/layers/AudioLayer.tsx
  src/layers/CaptionLayer.tsx
  src/layers/TransitionLayer.tsx
  src/schema.ts
  src/validation.ts
  src/fonts.ts
  src/index.ts
apps/web/
  src/editor/PlayerSurface.tsx
  src/editor/editorStore.ts
services/worker/
  src/render/renderComposition.ts
```

Keep the composition package free of API calls, browser storage, auth, and provider SDKs. It receives validated input and asset URLs or resolved local render paths through an adapter boundary.

## Canonical composition schema

The schema should be versioned and validated at every boundary.

```ts
interface CompositionDocument {
  schemaVersion: 1
  width: number
  height: number
  fps: number
  durationInFrames: number
  background?: string
  layers: Array<VideoLayer | AudioLayer | CaptionLayer | GraphicLayer>
  output: { format: 'mp4'; codec: string; audioCodec: string }
}
```

Each layer has a stable ID, z-order, start frame, duration, and source artifact reference. Caption cues carry text, locale, start/end frames, style ID, and optional word timing. Audio tracks carry trim, gain, and ducking metadata. Transitions are explicit intervals rather than implicit UI effects.

## Player integration

The editor serializes the current valid composition input and passes it to Remotion Player. During unsaved edits, the player may use a debounced local document. The API project version remains separate from local dirty state. Player errors surface as localized editor status and do not silently discard the draft.

Player controls must map to the canonical frame clock: play, pause, seek, duration, playback rate, and current frame. A timeline click computes a frame and updates the Player; the Player does not own project persistence.

## Render integration

A render request pins:

- Composition document version.
- Asset/artifact IDs and immutable storage versions.
- Output dimensions, FPS, format, and quality profile.
- Composition package version and font asset versions.
- Locale and caption track.

The worker validates the document, resolves private assets into an isolated render workspace, renders the selected composition, probes the output, and uploads the final artifact. It returns a render manifest with checksums and durations.

## Fonts and Unicode

Burmese captions require deterministic font availability in both browser preview and render workers. Package approved font files or provision them in the render image under a documented license. The same font family and weight mapping must be used in Player and server render. Test mixed English/Burmese captions, punctuation, numerals, and line wrapping.

## Performance policy

- Lazy-load Player and editor-only composition code after the dashboard.
- Keep composition props serializable and bounded.
- Avoid decoding every source asset in the browser; use poster frames and proxy media where appropriate.
- Use proxy or low-resolution preview assets for long/high-resolution sources.
- Do not recompute the entire composition on every keystroke; debounce and memoize layer data.
- Record render duration, memory, output size, and failure stage.

## UI animation policy

CSS handles hover, focus, opacity, color, and small panel transitions. Motion may handle drawer/spotlight choreography if it respects reduced motion. Remotion is reserved for effects that must appear identically in the video output and preview.

## Acceptance criteria

- The Player renders a composition from the same schema accepted by the render worker.
- Preview seek and playback map to frame-accurate timeline state.
- A render is reproducible from the pinned composition and artifact manifest.
- Burmese and English text render identically enough across preview and output for the agreed visual tolerance.
- Application UI remains usable if Player code fails to load, with a localized fallback and preserved draft.
- Remotion was added under the explicit Phase 5A–5F authorization; all four Remotion packages are pinned to the same version, 4.0.549.
