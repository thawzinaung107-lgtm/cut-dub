# Phase 2C performance report

## Measurement conditions

Measured with `scripts/measure-performance.mjs`: Chromium, 1440×900, three new contexts, cache disabled, 4× CPU slowdown, 40 ms latency, 1,250,000 bytes/s download and 625,000 bytes/s upload. Local HTTP preview servers, not a deployed CDN or production load test. Measurements overlapped other isolated verification activity on this VPS, so timing is indicative, not a statistical performance guarantee.

Evidence is under `/tmp/capdub-phase2c-evidence/`:

- `performance-before.json`: historical Phase 2B verification build, 632,364 B JS / 178,654 B gzip. It includes development React output and two 500 console responses per run from the old preview's missing API. Do not compare this timing directly with an integrated production build.
- `performance-before-production.json`: separately built Phase 2B production frontend, served at loopback 5193 with the same review API as Phase 2C. Its initial signed-out screen is authentication, not the new public home.
- `performance-delivery.json`: final production frontend served at loopback 5192 from `/tmp/capdub-phase2c-delivery-build`, including focus and phone-menu corrections. Earlier JSON measurements retain sample provenance; only this final artifact's byte totals are listed below.

Both production cases use a live API. A signed-out session probe returns HTTP 401 and Chromium emits one resource-console error per run. This is the expected unauthorized response, not an uncaught JavaScript exception. The report does not claim a zero-console-error result.

## Bundle measurements

Decimal KB; gzip is computed per file using Node `gzipSync`, not measured HTTP transfer compression. Vite preview itself does not imply CDN compression.

| Metric | Historical verification build | Phase 2B production baseline | Phase 2C production |
| --- | ---: | ---: | ---: |
| Initial-route decoded JavaScript | 632.364 KB | 384.764 KB | 329.527 KB |
| Initial-route JavaScript gzip | 178.654 KB | 114.917 KB | 103.008 KB |
| All JavaScript chunks | 632.364 KB | 384.764 KB | 498.401 KB |
| All JavaScript chunks gzip | 178.654 KB | 114.917 KB | 153.073 KB |
| All CSS chunks | 36.678 KB | 36.678 KB | 56.098 KB |

The initial production route decreases by 14.4% decoded / 10.4% gzip against the comparable build mode. Across all routes, JS increases by 29.5% decoded / 33.2% gzip: i18next resources, real onboarding, public home and responsive interaction code add functionality. Against the historical warning, initial JS decreases 47.9%, but part of that difference is build mode rather than code splitting. No claim that the entire application became smaller.

Current JS chunk roles: entry approximately 326.342 KB, Home 3.185 KB, auth 11.652 KB, Dashboard 30.508 KB, ProjectWorkspace 32.556 KB, shared project validation/client code 94.010 KB, API error helper 0.148 KB. Auth, Dashboard and ProjectWorkspace are `React.lazy` routes; project Zod validation is no longer eagerly loaded for public home. Workspace bundles wizard/editor together because they share one persisted project route and draft controller. No Remotion or speculative studio processing dependencies were added.

## Controlled loading results

Medians of three production runs; different signed-out pages, so these are release observations, not same-content rendering comparisons.

| Metric | Phase 2B production | Phase 2C production |
| --- | ---: | ---: |
| DOMContentLoaded | 581.3 ms | 526.5 ms |
| Window load | 586.4 ms | 526.6 ms |
| First contentful paint | 836 ms | 1288 ms |
| Largest contentful paint | 1236 ms | 1288 ms |
| Resource entries plus document | 5 | 10 |
| Console resource errors per run | 1 expected 401 | 1 expected 401 |

**No general page-speed win is claimed.** Reliable local fonts and the new home/route chunk introduce more resource requests. In this final sample FCP is slower despite reduced initial JS; LCP is slightly slower, with earlier Phase 2C sample medians ranging from 1168–1436 ms. Baseline external font stylesheet timing is not equivalent to verified local-font readiness. No Lighthouse score, real-user percentile, mobile device performance or worker capacity was measured.

## Font and dependency decisions

Four locally hosted WOFF2 assets, approximately 104.164 KB combined: Plus Jakarta Sans 400/700, Padauk Myanmar 400/700, with bundled license texts. `font-display: swap`, Unicode ranges for Padauk and system fallbacks; no Google font request in Phase 2C measurements. Local files remove external network availability as a prerequisite for Myanmar glyphs. Test evidence after network idle belongs in PHASE_2C_REPORT.

Retained Zod for shared draft validation, React and auth dependencies for real functionality; no validation removed for a better bundle number. Existing single-flight/debounced autosave remains in `useProjectDraft`, not duplicated into a second store. Route splitting uses React's existing APIs. This report makes no blanket claim that every component is memoized or every dependency tree is minimal.

## Resource observation

During verification: 4 available vCPUs; 7,941 MiB RAM, 3,302 MiB used, 4,638 MiB available, no swap; root disk 96 GiB total, 21 GiB used, 76 GiB available. Load average 3.02 / 2.26 / 2.73 while browser/build jobs ran. Snapshot only, not production sizing or a sustained-load benchmark. Separate review node API was approximately 146 MiB RSS and preview approximately 99 MiB at one subsequent observation; browser/test processes contribute additional transient memory.
