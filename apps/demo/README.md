# Info Bangli Bali stakeholder demo

This is a local, synthetic FE-00–FE-04 prototype. It has no login, database, API, worker, storage service, analytics, or publication connection. Do not deploy it as the public portal or newsroom CMS.

## Start

Use Node 26.14.0 and pnpm 12.25.1. From the repository root:

```bash
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm demo:dev
```

Open <http://127.0.0.1:3003>. The app binds to loopback. The demo production build is `pnpm demo:build`; start it with `pnpm --filter @ibb/demo start`. Set `NEXT_TELEMETRY_DISABLED=1` when building and running the demo.

All stories and people are fictional. The fixed demo clock is 27 November 2026 WITA. Browser `sessionStorage` holds the current actor, active role, draft, review state, and published demo projection. **Reset demo** in the newsroom clears them. A pending editor form is also stored locally until it is saved as a new revision or discarded.

## Walkthrough

1. Open the portal home, article, region, index, and search. The ad and multimedia areas are labeled placeholders.
2. Open `/cms` and use the **Aktor fiksi** selector. The role selector only lists that actor's assigned grants. Marketing sees the commercial brief but cannot open editorial work.
3. Select Maya (Reporter), open Article Studio, edit the typed blocks, and save a revision. Submit it for review.
4. Select Surya (Editor) as a distinct fictional actor, approve, and choose **Simulasikan terbit**. Return to the portal to see the browser-only projection.
5. Reset. Try a high-risk revision: Surya reviews first, then Wira (Chief) approves. Try a breaking revision without facts to see the denial. Wira can freeze the demo workflow.
6. Reset again to remove all local changes.

The role control is an explicit persona simulation, not authentication or production authorization. The only permitted link target typed in a block is `https://example.org`; there is no arbitrary HTML, embed, upload, or external media fetch.

## Checks

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test:demo
pnpm check:demo-isolation
pnpm test
pnpm demo:build
pnpm audit --audit-level high
```

The M00 database suite remains separate and unchanged. See `docs/design/prototype/IMPLEMENTATION_REPORT.md` for browser evidence, limitations, and rollback.
