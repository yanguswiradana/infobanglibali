# M01 implementation report — Auth and Scoped RBAC

**Approved main baseline:** `5bec9d7eda3b61d0893fc2223011f50851db5c39`  
**Branch:** `feature/m01-auth-rbac`  
**Task IDs:** `AUTH-01`, `AUTH-02`, `AUTH-03`, `AUTH-04`, `AUTH-05`  
**Security Tests:** `SEC-01`, `SEC-02`, `SEC-03`, `SEC-04`  
**Status:** Local implementation and verification complete; pending hosted CI, independent review, and owner merge decision.

## Summary of implemented components

- **Pure domain RBAC & authorization policy (`@ibb/domain`):** `packages/domain/src/authz.ts` defines the six roles (`owner`, `admin`, `chief`, `editor`, `reporter`, `marketing`), account-tier boundaries, single-active-grant evaluation (`authorizeAction`, never permission union), object-scope checks (`org`, `desk:<slug>`, `own`, `assigned`, `commercial`, `technical`), session timeouts (30-minute idle, 12-hour absolute), 5-minute MFA step-up freshness, role-switch eligibility, delegated Admin grant constraints, Owner-only account policy validation, and deterministic canonical proposal payloads.
- **Strict Zod schemas (`@ibb/validation`):** `packages/validation/src/authz.ts` pins `zod@4.6.7` and validates invitations, acceptance, login, step-up MFA, active-role switching, grant updates, account policy changes, authorization approvals, and audit queries with `.strict()` mass-assignment rejection.
- **PostgreSQL schema & least-privilege migration (`@ibb/db`, `infra/postgres/migrations/002-m01-auth-rbac.sql`):**
  - Owned by `core_owner` under `private_core`: `users`, `role_grants` (partial unique active grant index), `sessions`, `auth_accounts`, `auth_verifications`, `auth_two_factors`, `auth_rate_limits`, `user_invitations`, `authorization_changes`.
  - Owned by `audit_owner` under `audit`: `audit.audit_events` plus `SECURITY DEFINER` `audit.record_auth_event(...)` (search_path locked to `pg_catalog, audit`). `cms_runtime` receives `SELECT` on `audit.audit_events` and `EXECUTE` on `audit.record_auth_event`, with `UPDATE`/`DELETE`/`TRUNCATE` strictly denied. `portal_reader`, `worker_*`, and `audit_writer` remain isolated.
- **Better Auth & M01 Auth/RBAC service (`@ibb/auth`):**
  - Pins `better-auth@1.7.29` (MIT, published `2026-11-28T16:30:57.817Z`, satisfying `minimumReleaseAge: 10080`) with Drizzle PostgreSQL adapter (`private_core`), `disableSignUp: true` (invitation-only), `twoFactor` TOTP + backup codes + 5-attempt lockout, database-backed rate limiting, `databaseHooks.session.create.before` enforcing active user + `homeGrantId` + `authzEpoch`, and strict same-origin/CSRF checks (`assertSameOriginAndCsrf`).
  - `createM01AuthService` implements out-of-band `bootstrapOwner`, scoped `createInvitation` / `acceptInvitation`, `verifyStepUpMfa` (with 5-attempt lockout), `switchActiveRole` (session rotation revoking stale tabs and requiring fresh step-up on elevation), `proposeOrApplyGrantChange` and `proposeOrApplyAccountPolicyChange` (immediate reduction with epoch bump and session revocation vs `pending` hash-bound proposals for increases), `approveAuthorizationChange` (distinct independent approver, replay protection, optimistic version/epoch checks), `authorizeScopedObjectAccess`, and scoped `listAuditEvents`.
- **CMS API routes (`apps/cms/src/app/api/**`):**
  - `apps/cms/src/app/api/auth/[...all]/route.ts`
  - `apps/cms/src/app/api/v1/me/route.ts`
  - `apps/cms/src/app/api/v1/session/active-role/route.ts`
  - `apps/cms/src/app/api/v1/session/step-up/route.ts`
  - `apps/cms/src/app/api/v1/users/invitations/route.ts`
  - `apps/cms/src/app/api/v1/users/invitations/accept/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/grants/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/account-policy-changes/route.ts`
  - `apps/cms/src/app/api/v1/users/[id]/authorization-changes/[changeId]/approve/route.ts`
  - `apps/cms/src/app/api/v1/audit/route.ts`
  - All routes return `{ data, meta: { requestId } }` / `{ error: { code, message, fieldErrors? }, meta: { requestId } }` with `Cache-Control: private, no-store` and CSRF/origin enforcement.

## Risks, limitations, and rollback

- **Local synthetic scope:** Tested against disposable PostgreSQL 18.7 (`compose.yaml`) with synthetic users and secrets. No production deployment, hosted email delivery, or client staffing roster is configured (`CLIENT_OPEN_ITEMS.md` C04 remains open).
- **Pre-existing low dev advisory:** `pnpm audit --audit-level high` exits 0 with 0 high/critical vulnerabilities; 1 pre-existing low dev-only advisory (`minimatch@11.0.9` under ESLint) remains.
- **Rollback:** Close PR or revert `feature/m01-auth-rbac`; M00 `001-foundation.sql` and `apps/portal` remain unaffected.
