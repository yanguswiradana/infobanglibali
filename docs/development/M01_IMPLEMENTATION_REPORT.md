# M01 implementation report — Auth and Scoped RBAC

**Approved main baseline:** `5bec9d7eda3b61d0893fc2223011f50851db5c39`
**Branch:** `feature/m01-auth-rbac`
**Task IDs:** `AUTH-01`, `AUTH-02`, `AUTH-03`, `AUTH-04`, `AUTH-05`, `M01-RA` (`RA-01`–`RA-07`, `D024`)
**Security Tests:** `SEC-01`, `SEC-02`, `SEC-03`, `SEC-04`, `M01-RA`
**Status:** M01-RA three-role Single-Owner alignment implemented and locally verified; pending hosted CI on final push, independent acceptance review, and owner merge decision.

## Summary of implemented components (Active M01-RA Three-Role Single-Owner Architecture)

- **Pure domain RBAC & authorization policy (`@ibb/domain`):** `packages/domain/src/authz.ts` defines the strictly approved three roles (`owner`, `admin`, `staff` — removing `chief`, `editor`, `reporter`, `marketing`), sole-Owner account-tier boundaries (`switch_eligible` restricted to `owner`; fixed `admin` and `staff` accounts), single-active-grant evaluation (`authorizeAction`, never permission union), narrow `governance.confirm` separation (`admin` only), explicit object-scope checks (`org`, `desk:<slug>`, `own`, `assigned`, `commercial`, `technical` with explicit case assignment and commercial authorization gates), session timeouts (30-minute idle, 12-hour immutable absolute expiry), 5-minute MFA step-up freshness, governance grant/policy proposal validators, and deterministic canonical proposal payloads.
- **Strict Zod schemas (`@ibb/validation`):** `packages/validation/src/authz.ts` pins `zod@4.6.7` and validates invitations, confirmation decisions, acceptance, login, step-up MFA, active-role switching, grant updates, account policy changes (including `status` reactivation and grant updates), authorization approvals, session revocation, first-Admin provisioning, and audit queries with `.strict()` mass-assignment rejection and fail-closed legacy role rejection.
- **PostgreSQL schema & least-privilege single-Owner migration (`@ibb/db`, `infra/postgres/migrations/002-m01-auth-rbac.sql`):**
  - Owned by `core_owner` under `private_core`: `users` (partial unique `users_single_owner_idx`, `users_non_owner_switch_chk`), `role_grants` (partial unique active grant & single active `owner` index plus `role_grants_tier_invariant_trg` trigger enforcing tier/grant/scope invariants), `system_initialization_state` (tracking one-time Owner bootstrap & permanent first-Admin ceremony completion with `DELETE` denied), `sessions` (with immutable `absolute_expires_at`), `auth_accounts`, `auth_verifications`, `auth_two_factors`, `auth_rate_limits`, `user_invitations` (hash-bound `approval_status`, `proposal_hash`, requester epoch, and confirmer columns), and `authorization_changes` (`proposed_tier IN ('admin','staff')`, `proposed_status`, non-Owner constraints).
  - Owned by `audit_owner` under `audit`: `audit.audit_events` plus `SECURITY DEFINER` `audit.record_auth_event(...)` (search_path locked to `pg_catalog, audit`). `cms_runtime` receives `SELECT` on `audit.audit_events` and `EXECUTE` on `audit.record_auth_event`, with `UPDATE`/`DELETE`/`TRUNCATE` strictly denied. `portal_reader`, `worker_*`, and `audit_writer` remain isolated.
- **Better Auth & M01 Auth/RBAC service (`@ibb/auth`):**
  - Pins `better-auth@1.7.29` (MIT, published `2026-11-28T16:30:57.817Z`, satisfying `minimumReleaseAge: 10080`) with Drizzle PostgreSQL adapter (`private_core`), `disableSignUp: true` (invitation-only), `twoFactor` TOTP + backup codes + atomic 5-attempt lockout, database-backed rate limiting, default-deny 14/25 HTTP endpoint inventory, `databaseHooks.session.create.before` enforcing active user + `homeGrantId` + `authzEpoch` + grant-tier validation, and strict same-origin/CSRF checks (`assertSameOriginAndCsrf`).
  - `createM01AuthService` implements out-of-band `bootstrapOwner` & `provisionFirstAdmin`, two-step `createInvitation` (`staff` direct `201` vs `admin` hash-bound pending `202`), `confirmAdminInvitation`, `acceptInvitation`, `verifyStepUpMfa`, Owner-only `switchActiveRole`, sole-Owner-protected `proposeOrApplyGrantChange` and `proposeOrApplyAccountPolicyChange` (immediate reductions with epoch bump + session revocation; pending confirmations for escalations/reactivations), `revokeUserSessions`, `approveAuthorizationChange` (`governance.confirm` by distinct eligible Admin with snapshot-discovered global lock ordering and post-lock timestamps), `authorizeScopedObjectAccess`, and scoped `listAuditEvents`.
- **CMS API routes (`apps/cms/src/app/api/**`):**
  - `apps/cms/src/app/api/auth/[...all]/route.ts`
  - `apps/cms/src/app/api/v1/me/route.ts`
  - `apps/cms/src/app/api/v1/session/active-role/route.ts`
  - `apps/cms/src/app/api/v1/session/step-up/route.ts`
  - `apps/cms/src/app/api/v1/users/invitations/route.ts`
  - `apps/cms/src/app/api/v1/users/invitations/[invitationId]/confirm/route.ts`
  - `apps/cms/src/app/api/v1/users/invitations/accept/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/grants/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/account-policy-changes/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/authorization-changes/[changeId]/approve/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/sessions/revoke/route.ts`
  - `apps/cms/src/app/api/v1/audit/route.ts`
  - All routes return `{ data, meta: { requestId } }` / `{ error: { code, message, fieldErrors? }, meta: { requestId } }` with `Cache-Control: private, no-store` and CSRF/origin enforcement.

## Clean CI remediation — 2026-12-09

### Original hosted CI failures (`76e63f32ac7ca81a0bbbe4c5358c240adbab920d`)
- **Frontend Prototype (`demo`):** [run 48084958529](https://github.com/yanguswiradana/infobanglibali/actions/runs/48084958529/job/147542854867) — failed at `pnpm typecheck` (`packages/validation typecheck: src/authz.ts(2,51): error TS2307: Cannot find module '@ibb/domain' or its corresponding type declarations.`)
- **M00 Foundation (`foundation`):** [run 48084958609](https://github.com/yanguswiradana/infobanglibali/actions/runs/48084958609/job/147542851744) — failed with the same `TS2307` error.
- **M01 Auth and RBAC (`m01-auth-rbac`):** [run 48084959163](https://github.com/yanguswiradana/infobanglibali/actions/runs/48084959163/job/147542851423) — failed with the same `TS2307` error.

### Confirmed root cause and clean-checkout reproduction
- All workspace packages (`packages/*`) declare compiled `./dist/*.d.ts` and `./dist/*.js` entry points in `package.json` `exports`. Prior to M01, no `packages/*` depended on another `@ibb/*` workspace package, so `pnpm --recursive --if-present typecheck` (`tsc -p tsconfig.json --noEmit`) succeeded without emitted declarations. Once `@ibb/validation` imported `@ibb/domain` and `@ibb/auth` imported `@ibb/db`, `@ibb/domain`, `@ibb/observability`, and `@ibb/validation`, running `--noEmit` in a clean checkout left `packages/*/dist/` absent, breaking downstream declaration resolution.
- **Reproduced locally:** In a clean `git clone` of `76e63f32ac7ca81a0bbbe4c5358c240adbab920d` (zero `dist/`, `.next/`, `.tsbuildinfo`, or cached `node_modules`) using Node `v26.14.0` and pnpm `12.25.1`, `pnpm install --frozen-lockfile --strict-peer-dependencies && pnpm typecheck` reproduced the exact `packages/validation` `TS2307` failure (`Cannot find module '@ibb/domain'`).

### Selected correction and rationale
- Updated root `package.json` `"typecheck"` script to:
  `pnpm --filter "./packages/*" build && pnpm --recursive --if-present typecheck`
- **Rationale:** Building `./packages/*` via `pnpm` runs `tsc -p tsconfig.json` across all internal workspace packages in topological dependency order, enforcing full strict type checking while emitting `./dist/*.d.ts` declarations required by package `"exports"` before recursive `typecheck` checks all packages and apps (`apps/portal`, `apps/cms`, `apps/worker`, `apps/demo`). Compared to converting the entire repository to TypeScript project references (`composite: true`), this preserves `tsconfig.base.json`, Next.js app configs, `apps/demo` isolation, and strict compiler flags with a minimal single-line script change.

### Regression coverage and local verification
- Added `tests/workspace-typecheck.test.ts` (wired into root `pnpm test`) to verify root `typecheck` build ordering, strict `tsconfig.base.json` flags, zero tracked `dist`/`.next`/`.tsbuildinfo` artifacts, acyclic workspace dependency graph, and clean topological `tsc` declaration emission across all `packages/*`.
- Verified locally after remediation (`Node v26.14.0`, `pnpm 12.25.1`): `pnpm install --frozen-lockfile --strict-peer-dependencies`, `pnpm format:check`, `git diff --check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (`86/86` across `boundaries`, `local-env-scope`, `workspace-typecheck`), `pnpm test:m01` (`6` unit + `2` PostgreSQL integration suites), `pnpm test:database` (`12/12` on fresh disposable M00 PostgreSQL 18.7), `pnpm test:demo` (`25/25`), `pnpm check:demo-isolation`, `NEXT_TELEMETRY_DISABLED=1 pnpm demo:build`, `pnpm test:demo-headers` (`8` routes, `5` assets), `pnpm test:demo-artifact` (`6` traces, `1,501` references, `9` assets), independent builds of `@ibb/portal...`, `@ibb/cms...`, and `@ibb/worker...`, `pnpm audit --audit-level high` (`0` high/critical; `1` low dev-only `minimatch`), Gitleaks (`207` commits, `0` leaks), and Semgrep CE `p/default` (`204` files, `252` rules, `0` findings).

## Product-contract alignment note (Historical pre-M01-RA context — resolved in D024)

- **Historical discrepancy resolved:** During initial M01 verification, `apps/demo` (FE R09) displayed `Owner`, `Admin`, and `Staff`, whereas pre-alignment M01 implemented a six-role contract (`owner`, `admin`, `chief`, `editor`, `reporter`, `marketing`). On **2026-12-09**, the product owner resolved this discrepancy via **`D024`** in favor of strictly three production roles (`owner`, `admin`, `staff`) with single-Owner governance (**M01-RA**). The legacy six-role sections below record pre-alignment history only.

## Risks, limitations, and rollback

- **Local synthetic scope:** Tested against disposable PostgreSQL 18.7 (`compose.yaml`) with synthetic users and secrets. No production deployment, hosted email delivery, or client staffing roster is configured (`CLIENT_OPEN_ITEMS.md` C04 remains open).
- **Pre-existing low dev advisory:** `pnpm audit --audit-level high` exits 0 with 0 high/critical vulnerabilities; 1 pre-existing low dev-only advisory (`minimatch@11.0.9` under ESLint) remains.
- **Rollback:** Close PR or revert `feature/m01-auth-rbac`; M00 `001-foundation.sql` and `apps/portal` remain unaffected.

## Security verification & remediation — 2026-12-09

- Completed full evidence-driven security review of M01 (`f036c37533ed3ea46805a7c5850fdee9ea532577` against `5bec9d7eda3b61d0893fc2223011f50851db5c39`) documented in `docs/development/M01_SECURITY_REVIEW.md`.
- Confirmed and remediated 7 preliminary security defects (`M01-R01` through `M01-R07`), preserved `M01-R08` role contract discrepancy (`apps/demo` vs 6-role M01) untouched pending owner alignment before M02, and confirmed and remediated 4 additional findings (`M01-A01`–`M01-A04`):
  - **Immutable 12h session anchor (`M01-R01`):** Added `private_core.sessions.absolute_expires_at`, enabled `disableSessionRefresh: true`, clamped `expiresAt`/`rememberMe: false` and rotated cookie `Max-Age` to the immutable anchor, and enforced `absoluteExpiresAt` across domain and Better Auth session checks.
  - **Strict MFA verification provenance (`M01-R02`):** Stopped inferring `mfaVerifiedAt` from `twoFactorEnabled`, blocked Better Auth `/two-factor/disable`, OTP methods, `trustDevice: true`, `trust_device` cookies, and direct HTTP `/two-factor/verify-*` step-up calls while preserving initial TOTP enrollment.
  - **Transactional revalidation & deadlock-free locks (`M01-R03`):** Introduced `lockAndAuthorizeInTx` enforcing deterministic global lock ordering (`users` sorted -> `sessions` -> `role_grants` sorted -> `authorization_changes`) and revalidating live locked state inside every privileged mutation transaction.
  - **Atomic MFA lockout & infra error separation (`M01-R04`):** Replaced read-then-write counter with atomic SQL `CASE` increment/lockout update, reset expired locks cleanly, separated `INVALID_MFA_CODE`/`MFA_CONFLICT`/`RATE_LIMITED` from unexpected infrastructure failures (`503 MFA_UNAVAILABLE`), and verified concurrent single-use backup code consumption.
  - **Durable denied audits (`M01-R05`):** Moved denied security audit writes outside rolled-back transactions, committed `PROPOSAL_EXPIRED` status + audit durably before returning `409`, and preserved fail-closed atomic audit coupling for allowed mutations.
  - **One-time concurrent-safe `bootstrapOwner` (`M01-R06`):** Enforced `bootstrapOwnerSchema` (`422`), `pg_advisory_xact_lock(72819401)`, global user check (`409 BOOTSTRAP_ALREADY_INITIALIZED`), and durable denial audits while keeping bootstrap unexposed on HTTP routes.
  - **Runtime config & proxy trust hardening (`M01-R07`):** Added `validateCmsAuthConfig` (high-entropy `>= 32` char secret, wildcard-free origins, mandatory HTTPS for non-loopback & all production configs, explicit `CMS_BASE_URL` in production, explicit `CMS_TRUST_PROXY_HEADERS` opt-in disabling untrusted `x-forwarded-for`).
  - **Additional findings (`M01-A01`–`M01-A04`):** Blocked delegated `Admin` empty/upward/cross-desk grant removals, scoped `editor` (`own`), `chief` (`editorial`), and desk `admin` audit queries per `RBAC_MATRIX.md`, enforced `revokedAt`/idle/epoch/status across Better Auth endpoints, rejected duplicate grant specs (`422`), and incremented grant versions on reduction.
- Added `tests/m01-security-audit.test.ts` (wired into `pnpm test:m01`) covering negative HTTP routes, concurrency races, atomic lockout, audit durability/failures, and runtime env policies. Requires final independent security review before owner merge decision.

## Final Security Closeout (`F01` – `F04`) — 2026-12-09

- Completed targeted closeout verification of residual findings `F01`–`F04` on `feature/m01-auth-rbac` and remediated all confirmed gaps in `packages/auth/src/service.ts`, `packages/auth/src/better-auth.ts`, `apps/cms/src/app/api/auth/[...all]/route.ts`, `tests/m01-auth-rbac.test.ts`, and `tests/m01-security-audit.test.ts`:
  - **`F01` (Post-lock server time & monotonic session activity):** `lockAndAuthorizeInTx`, `approveAuthorizationChange`, `acceptInvitation`, and locked transaction mutations evaluate session/step-up/proposal expiry using fresh post-lock server timestamps, and `requireAuthenticatedSession` enforces monotonic `GREATEST(last_activity_at, now)` updates.
  - **`F02` (Privileged invitation guard):** Enforced `createInvitation` and `acceptInvitation` rejection for `accountTier: "owner"`, `owner` grants, and `switchEligible: true` (`DELEGATION_DENIED` / `APPROVAL_REQUIRED` + durable `denied` audit); confirmed `bootstrapOwner` remains strictly one-time; documented the required owner product decision on 2nd-Owner provisioning / quorum recovery before M02.
  - **`F03` (Rejection authority & scope):** Reordered `approveAuthorizationChange` so target lookup, `VERSION_CONFLICT`, `liveGrantRows` locking, and `validateDelegatedGrantChange` delegation/tier checks execute before applying `"rejected"`, persisting `authorization_change.reject` denials cleanly.
  - **`F04` (Complete `better-auth@1.7.29` HTTP endpoint inventory & default-deny):** Audited all 39 `better-auth@1.7.29` routes; exposed 14 explicit endpoints in `BETTER_AUTH_ALLOWED_ENDPOINTS` (`public`, `mfa`, `authenticated` with live-session/2FA/5m step-up checks), blocked 25 routes in `BETTER_AUTH_DISABLED_PATHS`, and enforced HTTP method+path default-deny in `apps/cms/src/app/api/auth/[...all]/route.ts` and `hooks.before`.
- Full details, reproduction evidence, exact line references, and endpoint inventory table recorded in [M01_SECURITY_REVIEW.md](file:///home/arcx/workspace/projects/infobanglibali/docs/development/M01_SECURITY_REVIEW.md).

## M01-RA — Production RBAC Alignment & Single-Owner Governance — 2026-12-09

- **Authorization & decision basis (`D024` / `RA-01`–`RA-07`):** Aligned all active M01 contracts, packages, PostgreSQL schemas, CMS HTTP endpoints, and regression tests from the superseded six-role/dual-Owner draft to the three-role (`owner`, `admin`, `staff`) Single-Owner architecture.
- **Migration policy verification & in-place rationale:** Verified via `git ls-tree main -- infra/postgres/migrations/` that only `001-m00-privilege-probes.sql` exists on approved `main` (`5bec9d7eda3b61d0893fc2223011f50851db5c39`). Because draft PR #9 is unmerged and M01 has never been released to a persistent environment, updating the unreleased `002-m01-auth-rbac.sql` in place preserves clean single-file M01 DDL without silent production history rewrites or lossy role-remapping migrations.
- **Key deliverables (`RA-01`–`RA-06`):**
  - **Contracts & docs (`RA-01`):** Updated `DECISION_LOG.md` (`D024`), `RBAC_MATRIX.md`, `EDITORIAL_STATE_MACHINE.md`, `API_CONTRACT.md`, `DATABASE_DESIGN.md`, `DATABASE_PRIVILEGES.md`, `SYSTEM_ARCHITECTURE.md`, `SECURITY_BLUEPRINT.md`, `THREAT_MODEL.md`, `SECURITY_TEST_PLAN.md`, `INCIDENT_RESPONSE.md`, `PRD.md`, `FEATURE_SPECIFICATION.md`, `M01_AUTH_RBAC.md`, `M10_ADVERTISING.md`, `MASTER_BACKLOG.md`, `CLIENT_OPEN_ITEMS.md`, and marked historical `docs/planning/03,04,05` as superseded.
  - **Domain & validation (`RA-02`):** Enforced `ROLES = ["owner", "admin", "staff"]`, `TIER_ALLOWED_ROLES`, Owner-only switching, `governance.confirm` separation, strict case/commercial scope guards, `validateGovernanceGrantProposal`, `validateGovernanceConfirmation`, and legacy role rejection across `@ibb/domain` and `@ibb/validation`.
  - **PostgreSQL invariants (`RA-03`):** Added `users_single_owner_idx`, `role_grants_single_active_owner_idx`, `users_non_owner_switch_chk`, `role_grants_tier_invariant_trg` + `private_core.enforce_grant_tier_invariants()`, `private_core.system_initialization_state` (`SELECT`/`INSERT`/`UPDATE` only for `cms_runtime`), and updated `user_invitations` + `authorization_changes` constraints.
  - **Governance, auth, & API routes (`RA-04`–`RA-05`):** Added `provisionFirstAdmin`, two-step `createInvitation` + `confirmAdminInvitation`, `proposalHash`-verified `acceptInvitation`, sole-Owner protections + atomic reactivation proposals, snapshot-discovered global lock ordering (`[actor, requester, target]`) inside `approveAuthorizationChange`, `revokeUserSessions`, and new CMS routes (`/api/v1/users/invitations/[invitationId]/confirm`, `/api/v1/users/[id]/sessions/revoke`).
  - **Preserved isolation & prior work:** Zero changes to `apps/demo` (UI/UX mobile right-side drawer at `2171e3f9` preserved intact) and all `M01-R01`–`R07`, `A01`–`A04`, and `F01`–`F04` security controls preserved.
- **Verification scope:** Verified locally on pinned `Node v26.14.0`, `pnpm 12.25.1`, and disposable PostgreSQL 18.7 (`compose.yaml`), including clean-checkout typecheck/build verification, foundation/M01/M00/demo test suites, Gitleaks, Semgrep CE, and `pnpm audit`. Hosted CI verification tracked on draft PR #9 against the exact final commit SHA.
