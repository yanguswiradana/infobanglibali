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

## Windows closeout verification — 2026-12-10

Verified on `feature/m02-cms-workspace` with a fresh disposable environment (Node 26.15.0 as a recorded deviation from the pinned 26.14.0, pnpm 12.25.1, PostgreSQL 18.7, disposable S3Mock, existing `.env.local` reused). M02 QA issues M02-QA01 through M02-QA04 were remediated in this pass; M03 remains out of scope.

| Gate | Command | Outcome |
|---|---|---|
| Frozen install | `pnpm install --frozen-lockfile --strict-peer-dependencies` | pass (lockfile OK; engine warning for Node 26.15.0) |
| Format / diff | `pnpm format:check`; `git diff --check` | pass after `prettier --write` on touched files |
| Lint | `pnpm lint` | 0 errors, 28 warnings (see classification below) |
| Typecheck | `pnpm typecheck` | pass (packages, portal, worker, demo, cms) |
| Foundation | `pnpm test` | 101/101 (boundaries 70 incl. 2 new portability tests, local-env-scope, workspace-typecheck) |
| M01 auth/RBAC | `pnpm test:m01` | 20/20 (6 domain + 1 RBAC + 13 security-audit, incl. F01 race fix, no unhandled rejections) |
| DB privileges | `pnpm test:database` | 12/12; regenerated `docs/development/evidence/M00_DATABASE_EVIDENCE.json` (verifiedAt 2026-12-10; `cms_runtime` `can_use` on `audit` now true under the applied M01 migration) |
| M02 navigation + login redirect | `vitest run tests/m02-navigation.test.ts tests/m02-login-redirect.test.ts` | 2/2 + 5/5 |
| Demo | `pnpm test:demo` (25/25), `check:demo-isolation`, `test:demo-headers` (8 routes, 5 assets), `test:demo-artifact` (6 traces, 1501 refs, 9 assets; Windows separator fix) | pass |
| Builds | `pnpm build` (packages, demo, portal, worker, cms) | pass; CMS routes `/` and `/[section]` dynamic as before |
| Audit | `pnpm audit --audit-level high` | pass; 1 pre-existing low dev-only advisory (`minimatch`) |
| Secrets | Gitleaks v8.28.0 over 224 commits | 0 leaks |
| SAST | Semgrep 1.189.0 `p/default`, 213 rules over apps/packages/scripts/tests/infra (113 files) | 0 findings, 0 errors |

Browser evidence (three isolated sessions, synthetic accounts, screenshots in `docs/development/evidence/m02-qa/` with `INDEX.md`, reviewed for secrets): TOTP login for all roles, Admin backup-code login, Owner invitation accepted via UI through TOTP enrollment to a staff workspace, palette search/filter/navigation, assignment list/board/calendar with service-unavailable placeholders and no fixture records, notification unavailable state, denial without disclosure for direct URLs, drawer open/close/Escape at 390/768px, sidebar at 1024/1280/1440px, no horizontal overflow at 320/390/768/1024/1280/1440px, reduced-motion without errors, logout, back-after-logout and revocation redirects to `/masuk?status=sesi`, authenticated `/masuk` redirecting to `/`, login error announced via `role=status` without backend detail, security headers re-verified live, and a clean application console.

M02-QA01 (hosted M01 failure `48313415049`): the `STEP_UP_REQUIRED` unhandled rejection was a test-code race in `tests/m01-security-audit.test.ts` F01 §2 — two concurrently rejecting promises awaited sequentially, so the second rejection fired before its handler attached. No product defect: post-lock fresh-timestamp step-up revalidation, the 5-minute window, 403 mapping and denied-audit writes are preserved. Fixed with `Promise.allSettled` plus assertion on both settled reasons. Unrelated to Windows path separators (CI runs Ubuntu).

M02-QA02: `scripts/check-boundaries.mjs` error messages now use portable forward-slash paths (detection logic untouched); 5 Windows failures fixed, 86/86 pre-existing assertions pass plus 2 new portability tests.

M02-QA03: `scripts/with-local-env.mjs` now spawns Windows `.cmd`/`.bat` shims via `ComSpec /d /s /c` with `CommandLineToArgvW`-compatible quoting; POSIX direct spawn unchanged, no `shell: true`, scope filtering and exit/signal handling preserved. Verified live (`pnpm.cmd --version`, scoped `node -e`) plus quoting unit tests; the temporary external launcher is removed from the workflow.

M02-QA04: `/masuk` probes the session server-side — a fully authenticated session redirects to `/`; MFA challenge/enrollment stays; expired/revoked/inactive sessions render the login form; a down auth service renders the truthful unavailable message. No return URLs, no open redirect, no loop (`/` and `/masuk` require opposite session states). Covered by `tests/m02-login-redirect.test.ts`.

Lint warning classification: the apps/demo `<a>`/`<img>` warnings are pre-existing. The M02 (apps/cms) warnings are acknowledged intent — plain `<a>` navigation performs full document requests so every workspace navigation rechecks the live session with no prefetch, and `<img>` serves the self-hosted static logo asset. No security, correctness or accessibility warning was ignored; no errors.

`apps/cms/AGENTS.md` is an auto-generated Next.js file produced by `next dev` (see its header); it is not committed and is now ignored via `.gitignore` so it never becomes part of the tree.

Still required: physical-device and screen-reader verification, independent acceptance review, owner merge decision. M03+, merge and deployment remain separately authorized.

## Focus restoration closeout — 2026-12-10

The documented follow-up (Escape from the command palette dropped focus to `document.body`) is resolved on this branch. Root cause: the palette (`apps/cms/src/app/(workspace)/controls.tsx`, native `<dialog>` + `showModal()`) never captured the originating element, so dismissal fell back to browser default focus handling, which lands on body after the dialog's state reset. Fix: `openPalette()` records the focused control (excluding body/document), moves focus to the search input, and `onClose` restores via `resolveFocusTarget(origin, trigger)` (`apps/cms/src/lib/focus.ts`), with the trigger button as the meaningful fallback; unusable origins (detached, hidden, disabled) resolve safely to the fallback or null. An explicit Tab/Shift+Tab wrap (`trapsFocus`/`nextTrapIndex`) was added after live testing showed native dialog Tab order escaping to the page behind the modal. No navigation-focus stealing (form submit performs a full document navigation), reduced-motion behavior unchanged, no new dependencies, listeners cleaned up as before.

Verified live (owner session, 1440px and 390px): button-open → search focused; Escape → trigger focused; Ctrl+K from the account control → Escape → that control focused; dismiss-button close → trigger focused; Tab wraps last→first and Shift+Tab first→last inside the modal; typed search + Enter navigates to `/audit`; three repeated open/close cycles; palette lists only role-permitted destinations (no unauthorized exposure). Automated coverage: `tests/m02-palette-focus.test.ts` (8 tests). Evidence screenshot `owner-390-palette.png` added to `docs/development/evidence/m02-qa/` and reviewed.

## Executed checks

In a fresh detached worktree on implementation commit `0afed77`, with Node 26.14.0 and pnpm 12.25.1, frozen strict installation, format, workspace typecheck, M02 unit tests (2), foundation tests (86), demo tests (25), demo isolation, all four independent builds, demo headers (8 routes and 5 assets), demo artifact isolation and high-severity dependency audit passed. The audit reported one low-severity advisory. Lint in the development checkout exited successfully with warnings for plain links and local images. The CMS build classified both workspace routes as dynamic.

Disposable PostgreSQL 18.7 on a separate Compose project passed database privileges (12) and M01 (20). Gitleaks found zero secrets across 221 commits. Semgrep ran 252 rules over 226 tracked targets with zero findings. A production build without runtime configuration redirected `/` and `/akun` to the safe login state, served `/masuk` with nonce CSP, DENY framing and private no-store, and returned 503 from `/api/v1/me`. Hosted CI and live authenticated browser acceptance are tracked separately.
