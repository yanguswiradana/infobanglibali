# M07 Master Prompt — Publication & Layout (Accelerated Parallel Development Mode)

> Status: PLAN ONLY. M07 implementation is NOT authorized yet — M07–M14 require
> separate authorization per AGENTS.md and docs/decisions/BATCH2_AUTHORIZATION.md.
> This prompt defines the execution contract so lanes can launch immediately
> once authorization lands. No code in this file; no M07 code exists on any
> branch.

## 1. Objective

Ship M07 Publishing, Homepage & Navigation (PUB-01–PUB-05) on a dedicated
`feature/m07-publication-layout` branch from merged `origin/main`, with full
verification, keeping all M04/M05/M06 guarantees. Ref: `docs/milestones/M07_PUBLISHING_HOMEPAGE.md`
(P0, depends on M04/M05/M06), `docs/development/M07_READINESS.md`.

## 2. Required reading (verify SHAs before starting)

- `docs/README.md`, `product/PRD.md`, `requirements/FEATURE_SPECIFICATION.md`,
  `docs/decisions/DECISION_LOG.md`, architecture + security contracts,
  `docs/development/MASTER_BACKLOG.md`, `docs/development/DEFINITION_OF_DONE.md`.
- `SECURITY.md`; `docs/security/CONTENT_INTEGRITY.md` (anti-judol: quarantine
  suspicious, keyword alone never blocks legitimate reporting — SEC-17);
  `docs/security/SECURITY_TEST_PLAN.md` (SEC-05/10/11/16); `docs/security/THREAT_MODEL.md`.
- Batch 2 outputs: `docs/development/BATCH2_CONTRACT.md`,
  `docs/development/BATCH2_IMPLEMENTATION_REPORT.md`,
  `docs/architecture/API_INVENTORY_BATCH2.md`,
  `docs/architecture/DATABASE_PRIVILEGES.md` (§ Batch 2 delta).
- Consolidated PRD governs scope; engineering contracts govern implementation.
  Escalate security/material conflicts rather than silently weakening constraints.

## 3. Mandatory security gates (all must PASS, none deferrable)

1. **Publication integrity** — only exactly-sealed revisions publish:
   `requireSealedRevision` + v3 manifest re-verification on every
   schedule/publish path; sealed digest bound end-to-end (approval →
   schedule → publish → projection); any digest/manifest drift fails closed
   with redacted audit + outbox (M04 WF-05 pattern).
2. **Legacy revision eligibility** — v1/v2 rules explicit and closed:
   v1 never publishes (legacy backfill only); v2 publishes only through the
   M04 path with complete attribution + policy; v3 requires full
   media/taxonomy manifests; no silent v2↔v3 conversion (sticky lineage holds).
3. **Public projection isolation** — portal reads a least-privilege
   projection only: `portal_reader` gains no private_core access beyond
   explicitly approved published relations; no draft, quarantine, rights, or
   account data reachable; portal imports neither `@ibb/auth` nor `@ibb/db`
   (boundary test enforced).
4. **SEC-16 payload integrity** — sealed payload verified at schedule claim,
   at publish execution, and at projection write; concurrent schedule claims
   serialize exactly-once (lease identity); projected-content change
   fail-closes manual publish (M04 concurrency matrix extended).
5. **Safe media delivery** — only `ready` processed variants served;
   no raw originals/quarantine bytes publicly routable; private preview stays
   authorized, no-store, attachment, sniff-safe; CDN/R2 promotion only behind
   separate approval (S3Mock remains the authorized backend until then).
6. **Anti-judol** — `docs/security/CONTENT_INTEGRITY.md` enforced at
   input/save/review/publication: strict schema, normalized Unicode/URL,
   scheme/host policy, hidden-text and link-pattern checks; suspicious content
   quarantined for reviewers, never auto-deleted or silently rewritten;
   legitimate gambling journalism (SEC-17) must keep passing; incident runbook
   wired (freeze, revoke, withdraw, purge, audit).

## 4. Lane plan (disjoint write scopes; orchestrator integrates shared files)

| Lane                                      | Scope                                                                                                                                                                                                    | Validation owner                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| A — Projection + eligibility (PUB-01)     | projection writer, eligibility adapters (media/taxonomy gates into publish cascade), `worker_publisher` least-privilege reads                                                                            | DB-backed eligibility + publish suites |
| B — Shell + section registry (PUB-02)     | typed fixed-shell sections, registry DDL + service, no public route wiring                                                                                                                               | unit + DB suites                       |
| C — Curation + navigation (PUB-03)        | manual/automatic/hybrid curation, nav writes, redirects one-hop internal only                                                                                                                            | DB + route suites                      |
| D — Protected preview + approval (PUB-04) | no-store authorized preview, independent approval path, SEC-11 invalidation after withdrawal                                                                                                             | route + E2E suites                     |
| E — Breaking/rollback/cache (PUB-05)      | server-side expiry, audited rollback, atomic publish, urgent purge + reconciliation                                                                                                                      | concurrency + E2E suites               |
| F — Safe media delivery                   | variant-only public refs, preview headers, R2-gating placeholders (no live integration)                                                                                                                  | media suites + E2E                     |
| G — Independent review + E2E              | continuous SEC-05/11/16/17 probes, judol fixtures (unicode variants, hidden anchors, injected metadata, unsafe redirect, malicious advertiser, post-publish tamper, legitimate report), real-browser E2E | E2E + final report                     |

Shared files (`packages/auth/src/service.ts`, guards, workflow-publish, migration
registration) are orchestrator-owned: lanes code against them with a DB hold,
the orchestrator integrates. Migrations are forward-only (015+), never rewrite
001–014; lock ordering extends the Batch 2 contract.

## 5. Non-negotiables

- Local synthetic environment + disposable PostgreSQL/S3Mock only. No
  production deployment, paid service activation, real client data, external
  analytics, or public launch without separate authorization.
- No M07 implementation before its authorization lands; this prompt is the
  only M07 artifact until then.
- No arbitrary HTML/JS/CSS, no AI autonomous publication, no self-approval,
  no permission union; MFA staff; single real actor across role switches.
- Forward-only migrations; preserve QA data; default-deny + object scope on
  every operation; portal DB read-only published projection.

## 6. Verification + delivery

- `pnpm test:m04` (M04 regression) + new `test:m07` suites + affected
  `test:m05`/`test:m06` lanes + `test:database` + real-browser E2E, all on
  disposable DB; never two DB suites concurrently.
- `pnpm format:check`, `lint` (0 errors), `typecheck`, boundary tests,
  portal/CMS/worker builds, `pnpm audit`, gitleaks, semgrep.
- New `batch-07-publication.yml` hosted CI; exact-SHA green required.
- PR stays draft and unmerged until acceptance; base/head SHAs, task IDs
  (PUB-01–PUB-05, SEC-05/10/11/16/17), changed files, evidence, rollback.
- Consolidated report after the complete gate: verdict per mandatory gate,
  commands + exit statuses + log evidence; stop at blockers requiring
  cost/legal/client/security decisions.
