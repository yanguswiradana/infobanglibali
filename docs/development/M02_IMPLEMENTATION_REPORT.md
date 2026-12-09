# M02 implementation and acceptance

Baseline `7fb2e5c92ef8eb9257bc5d9b356a450d287d5730`. See [authorization](../decisions/M02_AUTHORIZATION.md). CMS-01 precedes CMS-02 and CMS-03. Review and owner acceptance remain open.

| Task | Routes and availability | Policy and source |
|---|---|---|
| CMS-01 | `/masuk` supports credentials, invitation redemption, TOTP enrollment and TOTP/backup challenge. Workspace requires a live M01 session. | Existing M01 auth, invitation, step-up and role-switch endpoints. Only Owner accounts with explicit live target grants see the switch form. |
| CMS-02 | `/` role dashboard and menu search. `/audit` scoped activity. | Dashboard reads current actor and grant. Audit uses M01 scope checks and shows only action, outcome and time. No operational counts. |
| CMS-03 | `/penugasan` list, board and calendar presentation. `/notifikasi` unavailable state. | Assignment service depends on editorial implementation. Notifications depend on the notification service. Neither returns fixture records or offers mutations. |

The Owner menu shows governance and oversight. Admin sees editorial and governance confirmation entries. Staff sees personal work. Permission-filtered navigation doubles as the command registry and protected destination allowlist. Account management, governance proposal discovery, article operations, media, taxonomy, organization settings and preferences link to explicit availability states. See [navigation policy](../../apps/cms/src/lib/navigation.ts).

## Local setup

Use Node 26.14.0 and pnpm 12.25.1. Install with `pnpm install --frozen-lockfile --strict-peer-dependencies` and build packages with `pnpm --filter './packages/*' build`. On a new disposable local environment, follow the repository's `local:setup`, `local:up`, `local:health` and `local:smoke` workflow. Follow the [M01 report](M01_IMPLEMENTATION_REPORT.md) for schema and out-of-band bootstrap and first-Admin ceremonies. Use only synthetic accounts and M01 invitation and grant services. Keep the auth secret in the local process environment. Launch with `node scripts/with-local-env.mjs cms pnpm --filter @ibb/cms dev --port 3002` and open `http://127.0.0.1:3002/masuk`. Production-mode configuration requires HTTPS.

The UI copies the verified local demo logo as a presentation asset and retains both OFL notices. Asset rights, original master and production approval remain release gates.

## Acceptance evidence still required

Collect real browser sign-in, MFA enrollment with secrets excluded, Owner/Admin/Staff dashboards, role switching, mobile drawer, palette, assignments, calendar, notifications and access denial. Index screenshots by role and viewport. Exercise expired and revoked sessions, stale tabs, back navigation, focus, responsive widths and assistive technology. Screenshots and authenticated browser acceptance are pending.

## Executed checks

In a fresh detached worktree on implementation commit `0afed77`, with Node 26.14.0 and pnpm 12.25.1, frozen strict installation, format, workspace typecheck, M02 unit tests (2), foundation tests (86), demo tests (25), demo isolation, all four independent builds, demo headers (8 routes and 5 assets), demo artifact isolation and high-severity dependency audit passed. The audit reported one low-severity advisory. Lint in the development checkout exited successfully with warnings for plain links and local images. The CMS build classified both workspace routes as dynamic.

Disposable PostgreSQL 18.7 on a separate Compose project passed database privileges (12) and M01 (20). Gitleaks found zero secrets across 221 commits. Semgrep ran 252 rules over 226 tracked targets with zero findings. A production build without runtime configuration redirected `/` and `/akun` to the safe login state, served `/masuk` with nonce CSP, DENY framing and private no-store, and returned 503 from `/api/v1/me`. Hosted CI and live authenticated browser acceptance are tracked separately.
