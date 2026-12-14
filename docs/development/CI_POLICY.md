# CI Cost Policy (Dec 2026)

## Why

The account budget is 2,000 hosted minutes per month with no additional
spend. Verify the remaining balance before approving hosted verification.

The historical sample uses the latest job attempt per run, from GitHub's
start and end timestamps, and rounds each Linux job up to a whole minute.
Each cycle had seven PR jobs and one additional Batch-07 push job.

| M07 head | Raw runner time | Estimated billed minutes |
| --- | ---: | ---: |
| `86a79e0` | 44m 03s | 47 |
| `3db6346` | 44m 28s | 48 |
| `04e127a` | 39m 14s | 45 |
| Total | 127m 45s | 140 |

The sample averages about 43 raw minutes per cycle. The earlier estimate
of about 115 minutes for three cycles has no matching run selection in
this sample. At `04e127a`, the seven PR jobs alone took 32 raw minutes
(37 rounded minutes). As a planning estimate, allow **44 billed minutes**
for the first full PR event with the optimized workflows, including seven
acceptance gates billed at one minute each. Verify actual duration and
cache performance after the first approved hosted run.

## Trigger strategy (all workflows under `.github/workflows`)

- `pull_request` to `main` with types `[opened, synchronize, reopened,
ready_for_review, labeled]` + `paths-ignore: [docs/**, **/*.md]`.
  Feature-branch `push` triggers removed (`m00` keeps post-merge `main`
  verification). Updates to an open PR use the `synchronize` trigger.
- Draft PR syncs (without label `ci:full`) skip the heavy job. The
  `acceptance-gate` job fails closed (red) — skipped is never reported as
  success. Each of the seven workflows still schedules its gate. Estimate
  **at least 7 billed Linux minutes per qualifying draft event** when all
  seven gates acquire a runner. Seven minutes assumes each gate finishes
  within one minute. The skipped full jobs use zero runner minutes.
  A gate only passes when its full job succeeds.
- A draft with `ci:full` keeps running full CI on later qualifying events.
  Adding any label triggers evaluation, so adding another label can restart
  a ready or already opted-in PR under the workflow concurrency rules.
  Removing `ci:full` takes effect at the next qualifying event.
- The PR path filter also matches governance Markdown and non-Markdown
  files under `docs/`. Classify documentation-only changes by reviewing
  the actual diff. An absent workflow provides no acceptance evidence.
  A documentation-only merge to `main` can still trigger M00 and its gate.
- The first push of the optimization branch with no open PR schedules no
  run. For a single full validation event, open a ready PR targeting `main`
  once the owner separately approves the exact SHA, base, event and budget,
  and the PR diff is CI-only. Avoid prior draft creation and later labels,
  pushes or dispatches that could schedule duplicate verification.
- Each `workflow_dispatch` runs one selected workflow when dispatch is
  available. GitHub requires the workflow file on the default branch.
  Batch-07 exists on the M07 baseline, whose workflows lack a dispatch
  trigger. Use one approved PR event for the initial bootstrap validation.
- Concurrency `cancel-in-progress` on every workflow (unchanged).

## Caching (perf-only, never correctness)

- `setup-node` `cache: pnpm` on every workflow (lockfile-keyed).
- The pinned pnpm setup action reads `run_install: false`. The separate
  `pnpm install --frozen-lockfile --strict-peer-dependencies` step installs
  the workspace dependencies once. Historical hosted logs also showed
  one workspace install per job.
- `actions/cache` (pinned SHA, v4.3.0) for Playwright Chromium in Batch-02
  and Batch-07 (`~/.cache/ms-playwright`, keyed by runner OS, architecture,
  and `pnpm-lock.yaml`). Both suites use Chromium's default headless shell,
  so CI installs only that browser. The dedicated cache key
  excludes prior full-browser archives. The installer and browser tests
  share the cache directory. Both jobs can start cold and attempt to save
  the same key on the first PR. Cache hits and savings require measurement.

## Local-first verification

- Routine: `pnpm verify:fast` (format, lint, build packages, typecheck,
  boundaries, fast unit suites). Run before every push.
- Integration/closeout: `pnpm verify:local` — mirrors the hosted Batch-07
  gate order (versions → `local:setup` + `local:up` → format → lint →
  typecheck → test → m04 → m05 → m06 → m07 → database → portal/cms/worker
  builds → E2E m07 → audit). Install the pinned headless shell before E2E.
  Run both pinned scans locally from a standalone full-history clone whose
  Git metadata is visible inside the scan container.
- A checkout alone does not isolate Compose. Verify the Docker context,
  a unique project, distinct loopback ports, and candidate-only synthetic
  endpoint configuration before starting the stack. For an isolated port
  mapping, set `LOCAL_VERIFY_POSTGRES_PORT` and `LOCAL_VERIFY_S3_PORT` for
  the health and smoke commands. Use the same verified target for teardown.
- Local green is evidence, never a substitute for the hosted exact-SHA
  acceptance run. Always record SHA + counts.

The worktree can grow after builds and browser tests. Next.js stores
regenerable Turbopack data in `apps/*/.next/cache/turbopack` and
`apps/*/.next/dev/cache/turbopack`. These directories can be cleared with
the relevant Next.js processes stopped. Package dependencies and local
Playwright browsers are also ignored by Git.

## Security coverage preserved

Same gates, fewer triggers: format, lint, typecheck, boundaries, full
regression suites (m01–m07, database privileges, migration lifecycle),
portal/CMS/worker builds, browser E2E, `audit --audit-level high`,
gitleaks full-history, Semgrep `p/default`. Nothing deleted — only when
and how often they execute.

## Branch & merge rules (no branch protection available on this plan)

- Keep development local until the owner authorizes one exact-SHA hosted
  event. Before a CI-only bootstrap PR, verify the approved base and head,
  local evidence, expected check inventory and budget. Leave `ci:full`
  unused for that event.
- Manual acceptance requires all seven full jobs and seven acceptance gates
  to succeed on the approved run set. Identify gates by workflow, run ID,
  attempt and job. A missing, skipped, failed, cancelled, neutral or stale
  result blocks acceptance. Compare each logged checkout commit, parents
  and tree with the approved Git objects before requesting owner merge
  approval. Budget the separate post-merge M00 trigger where it applies.
- Docs-only changes: review-merge allowed without CI.
- Never bypass: no auto-merge, no admin override tooling, no secret use.

## Rollback

Prepare a revert of the complete reviewed CI-only delta against the current
approved base. Include workflow, package and verification script changes,
template, ignore rules and policy. Preserve product and migration history.
Revalidate restored coverage and trigger behavior locally. Obtain separate
approval for any push, hosted proof or merge, including the potential cost
of restored legacy PR workflows and the post-merge M00 trigger.

## Limitations (accepted)

- Draft PRs show a red gate until run — intended fail-closed signal.
- A code or configuration change passes the PR path filter. Draft status
  and `ci:full` then determine whether the full job runs.
- Consolidation into fewer workflows deferred: milestone workflows keep
  their names/checks so history stays comparable (revisit post-M07).
- Self-hosted runner: not registered. Requires dedicated isolation,
  no-secret operation, and explicit authorization (see directive §7).
