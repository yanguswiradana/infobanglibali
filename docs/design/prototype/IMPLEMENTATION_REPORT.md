# FE-00–FE-04 implementation report

**Approved main baseline:** `f9b0a11de228b783442c4abaadf302d720840a87`
**Branch:** `feature/frontend-prototype`
**Scope:** isolated `apps/demo` only, synthetic stakeholder walkthrough.
**Status:** local implementation and browser QA; independent review and owner merge remain pending.

## Milestone matrix

| Milestone | Acceptance evidence | Status |
| --- | --- | --- |
| FE-00 brand foundation | Verified repository logo copied without recoloring; local Montserrat/Open Sans with OFL notices; palette tokens, gallery, portal/CMS shells, isolated build and import guard. | Implemented; browser and build checks below. |
| FE-01 public portal | Home, article, category, region, index, author, search, legal placeholder; mobile menu, labeled ad/media slots, corrections and demo publication projection. | Implemented; browser journey below. |
| FE-02 CMS workspace | Persona and active grant selectors, role-aware navigation, dashboard, naskah filter, tasks, media, taxonomy, homepage preview, settings readout, notifications, reset. | Implemented; role checks below. |
| FE-03 Article Studio | Typed blocks, safe local link policy, revision history, browser autosave, stale-version feedback, independent approval, high-risk two-person path, breaking fact gate, sponsor brief, independent freeze release, simulated publish, withdrawal. | Implemented; unit and browser checks below. |
| FE-04 QA and handoff | Browser checks across required widths, screenshots, accessibility spot checks, local and hosted gates, source isolation. | Local evidence recorded; hosted CI is recorded after PR push. |

## Brand and dependency provenance

The demo copies `docs/design/brand/logo-demo.png` to `apps/demo/public/logo-demo.png`. Both SHA-256 hashes are `e64ef6177ddbb268643bd36f8892695a7b9d3f940a2ee67480fda8dd2e7c3836`, matching `ASSET_MANIFEST.md`. The cropped transparent padding preserves the mark's proportions while displaying its visible symbol at approximately 86 px. The 256 px derivative is for demo only; the original high-resolution master and final rights approval remain release gates.

Fonts are local variable TrueType files from the official [Google Fonts repository](https://github.com/google/fonts/tree/659809eda7ec80537c26fcc286990c183a71dab0/ofl), pinned to commit `659809eda7ec80537c26fcc286990c183a71dab0`. [Montserrat](https://github.com/google/fonts/tree/659809eda7ec80537c26fcc286990c183a71dab0/ofl/montserrat) and [Open Sans](https://github.com/google/fonts/tree/659809eda7ec80537c26fcc286990c183a71dab0/ofl/opensans) are under SIL OFL 1.1; their notices are retained beside the binaries. SHA-256: Montserrat `0f7b311b2f3279e4eef9b2f968bcdbab6e28f4daeb1f049f4f278a902bcd82f7`; Open Sans `36643644f318a812aab2d2ed3bb98f8cf0872527f835fe9398d95fe6b9adb878`. No runtime font CDN call occurs. The demo reuses the pinned Next 16.4.6 and React 19.3.1 dependencies already present in the M00 lockfile; only a new workspace importer was added. The release-age policy and exact exception remain unchanged.

Token inventory: Bangli Green `#8BC53E`, Info Blue-Grey `#34505C`, Samoyed Cream `#F3E6DB`, Forest Green `#455339`, Soft Beige `#D6D1BD`; supporting ink `#213038`, paper `#FBFCF8`, white, line, muted and semantic states. Montserrat heads, Open Sans body. Shared primitives include branded shells, story cards, badges, labeled inputs, buttons, empty/loading/error states, ad slots, navigation, and typed article blocks. CSS keeps portal and newsroom layouts distinct.

## Browser QA

Automated local Playwright browser commands against the pinned Node 26.14.0 production build passed 13 portal/CMS/workflow journey checks: mobile menu, search, home-to-article, category, region, Marketing isolation, sponsor navigation, self-approval denial, submit, independent approval, demo projection, freeze, and reset. A second pass verified autosave restore, high-risk Chief approval, breaking fact denial, and sponsor brief; it found a hidden stale-version message, which was fixed and retested in the final pass.

The final responsive sweep tested 7 routes at 1440, 768, 390 and 360 px (28 viewport-route pairs): zero horizontal overflow. All observed browser requests were same-origin; sampled internal links returned no HTTP errors. First keyboard Tab reached the visible skip link. Reduced-motion emulation was recognized. Measured contrast: Forest Green on white 8.24:1, Info Blue-Grey on white 8.58:1, ink on paper 13.20:1, ink on Bangli Green 6.57:1. These checks do not constitute complete WCAG 2.2 AA certification or production security validation.

Final workflow review also blocked high-risk relabeling to any lower-control path and required a different supervisor to release a freeze. Regression assertions cover both paths; they do not replace server-side enforcement in a future product milestone.

The final browser spot check confirmed that the Chief who froze the demo cannot release it, a different granted Chief can release it, and reset restores the initial state. The Owner role has no Studio route and cannot release a freeze through the workflow action.

The screenshot index in `evidence/README.md` lists desktop, tablet, mobile, article, CMS, studio, and component gallery captures. All screenshots show fictional content and the persistent demo label.

## Isolation, limitations, and rollback

`scripts/check-demo-isolation.mjs` rejects demo imports of auth, DB, CMS/worker/server sources and network APIs, and production imports of demo code. Unit fixtures test negative cases. The demo manifest depends only on Next, React, and React DOM. No production app route, DB identity, workflow, migration, credential, or deployment configuration was changed. The scanner guards the source graph; it is not a complete runtime sandbox. Browser state can be changed by a user with developer tools and is never evidence of server-side RBAC.

This prototype has no real authentication, MFA, persisted server data, publishing API, media upload, search index, analytics, provider integration, or actual news verification. Legal identity and policies are placeholders awaiting approval. The sponsor, breaking, freeze and approval controls are illustrative state transitions. Client brand sign-off and original logo rights remain open. Product E2E, deployed DAST, full ASVS, load tests, and provider contracts belong to their authorized product milestones.

Run `pnpm --filter @ibb/demo dev` on Node 26.14.0 to start locally and use **Reset demo** between stakeholder walkthroughs. To roll back, close the draft prototype PR and discard `feature/frontend-prototype`; no production migration or deployment exists. The M00 branch and merged baseline remain intact.

## Verification record

| Exact command or check | Actual local result |
| --- | --- |
| `pnpm install --frozen-lockfile --strict-peer-dependencies` | Passed; lockfile satisfies supply-chain policy. Local Node 26.13.1 emitted a version warning because 26.14.0 is pinned. |
| `pnpm format:check` | Passed. |
| `pnpm lint` | Passed with zero warnings. |
| `pnpm typecheck` | Passed after ownership of Docker-created ignored `.next` output was returned to the local user. The first attempt failed with EACCES on generated route types; no source defect caused it. |
| `pnpm test` | Passed: 82 M00 unit/boundary tests. |
| `pnpm test:demo` | Passed: 15 workflow and isolation tests. |
| `pnpm check:demo-isolation` | Passed. |
| `pnpm local:health`, `pnpm local:smoke` | Passed after `pnpm local:up` started the existing disposable M00 services. Initial health check before startup failed with connection refused on local S3Mock port 9090. |
| `pnpm test:database` | Passed: 12 real PostgreSQL privilege tests; redacted M00 catalog artifact refreshed. |
| `pnpm audit --audit-level high` | Passed: no known vulnerabilities. |
| `docker run --rm --volume <repo>:/src:ro --workdir /src semgrep/semgrep@sha256:2e45517a85e13a9cca14a2a00df6bb48affd66b8ebfae1b0991cd57578362fb0 semgrep scan --config p/default --error --metrics off` | Passed after commit: 177 tracked text targets, 252 rules run, 0 findings. |
| `docker run --rm --volume <repo>:/repo:ro --workdir /repo ghcr.io/gitleaks/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f git --redact --no-banner --exit-code 1 .` | Passed after commit: 176 commits scanned, no leaks found. |
| `docker run --rm --volume <repo>:/workspace --workdir /workspace/apps/demo --env NEXT_TELEMETRY_DISABLED=1 node:26.14.0-bookworm-slim node node_modules/next/dist/bin/next build` | Passed, standalone demo build. The same pinned image command with workdirs `apps/portal` and `apps/cms` passed independently; `apps/worker` passed `node node_modules/typescript/bin/tsc -p tsconfig.json`. |
| Local Playwright browser automation against `http://127.0.0.1:3003` | 13/13 portal/CMS/editorial journey checks passed. Additional autosave, stale-version, high-risk, breaking, and sponsor checks passed after fixing the visible conflict message. 28 viewport-route pairs had no horizontal overflow. |
| Browser accessibility spot checks | Six routes: zero unlabeled form fields, unnamed buttons, missing image alt attributes, or missing/duplicate main landmarks. First Tab reached the visible skip link; reduced-motion emulation active. |
| `git diff --check` | Passed. |

The local browser CLI named in the optional agent skill was unavailable; the connected Playwright browser tool was used. Browser automation here is local QA evidence, not a committed cross-browser CI test suite. CI security scans and exact hosted run links are recorded in the draft PR after the push. Product E2E and production assurance remain deferred.
