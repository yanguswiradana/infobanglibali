# CI Cost Policy (Dec 2026) — normative for all active branches

## Why

Shared personal-account quota: 2.000 hosted minutes/month, $0 extra spend,
paid usage blocked. Measured Dec 2026: ~43 min per M07 iteration (7
workflows × push+PR duplication), ~115 min in a single day. Remaining quota
at policy date: 195 min until 2027-01-01. Full auto regression on every
push is discontinued.

## Trigger strategy (all workflows under `.github/workflows`)

- `pull_request` to `main` with types `[opened, synchronize, reopened,
ready_for_review, labeled]` + `paths-ignore: [docs/**, **/*.md]`.
  Feature-branch `push` triggers removed (`m00` keeps post-merge `main`
  verification). Updates to an open PR use the `synchronize` trigger.
- Draft PR syncs (without label `ci:full`) skip the heavy job. The
  `acceptance-gate` job fails closed (red) — skipped is never reported as
  success. Each of the seven workflows still schedules its gate. Estimate
  **7 billed Linux minutes per qualifying draft event** assuming each gate
  executes within one billed minute. There is no heavy-job runner usage.
  A gate only passes when its full job succeeds.
- A draft with `ci:full` keeps running full CI on later qualifying events.
  Adding any label triggers evaluation, so adding another label can restart
  a ready or already opted-in PR under the workflow concurrency rules.
  Removing `ci:full` takes effect at the next qualifying event.
- Docs-only PRs skip CI entirely (docs cannot change runtime); merge on
  review per the PR template.
- `workflow_dispatch` on every workflow = the single explicit, quota-aware
  final acceptance run. Never used to test workflow edits.
- Concurrency `cancel-in-progress` on every workflow (unchanged).

## Caching (perf-only, never correctness)

- `setup-node` `cache: pnpm` on every workflow (lockfile-keyed).
- `actions/cache` (pinned SHA, v4.3.0) for Playwright Chromium in Batch-02
  and Batch-07 (`~/.cache/ms-playwright`, keyed by `pnpm-lock.yaml`).
  Chromium installation and the browser test runners use the same cache
  directory. The install step still ensures the pinned browser is available.

## Local-first verification

- Routine: `pnpm verify:fast` (format, lint, build packages, typecheck,
  boundaries, fast unit suites). Run before every push.
- Integration/closeout: `pnpm verify:local` — mirrors the hosted Batch-07
  gate order (versions → `local:setup` + `local:up` → format → lint →
  typecheck → test → m04 → m05 → m06 → m07 → database → portal/cms/worker
  builds → E2E m07 → audit). Gitleaks and Semgrep remain hosted steps (pinned Docker images); run their local
  docker equivalents when changing scan surface.
- Local green is evidence, never a substitute for the hosted exact-SHA
  acceptance run. Always record SHA + counts.

## Security coverage preserved

Same gates, fewer triggers: format, lint, typecheck, boundaries, full
regression suites (m01–m07, database privileges, migration lifecycle),
portal/CMS/worker builds, browser E2E, `audit --audit-level high`,
gitleaks full-history, Semgrep `p/default`. Nothing deleted — only when
and how often they execute.

## Branch & merge rules (no branch protection available on this plan)

- Keep PRs draft until ready; `ci:full` forces a run on drafts.
- Never merge with a red acceptance-gate. Final acceptance requires a
  green run at the exact head SHA (link in PR body).
- Docs-only changes: review-merge allowed without CI.
- Never bypass: no auto-merge, no admin override tooling, no secret use.

## Rollback

Revert the workflow files (and this doc) to `main`: full auto regression
returns. Rollback is a normal PR; it does not need hosted proof beyond
the standard gate.

## Limitations (accepted)

- Draft PRs show a red gate until run — intended fail-closed signal.
- `paths-ignore` is docs-only by design; any code/config change runs full.
- Consolidation into fewer workflows deferred: milestone workflows keep
  their names/checks so history stays comparable (revisit post-M07).
- Self-hosted runner: not registered. Requires dedicated isolation,
  no-secret operation, and explicit authorization (see directive §7).
