# M01 security verification and targeted remediation report

**Review target baseline:** `f036c37533ed3ea46805a7c5850fdee9ea532577` (branch `feature/m01-auth-rbac`, Draft PR #9)  
**Approved `main` baseline:** `5bec9d7eda3b61d0893fc2223011f50851db5c39`  
**Node / pnpm:** `26.14.0` / `12.25.1` (`better-auth@1.7.29`, `zod@4.6.7`, `drizzle-orm@0.45.4`, PostgreSQL `18.7`)  
**Review boundary:** Evidence-driven security review and minimal M01-scoped remediation only. Does not merge PR #9, authorize M02, alter production or prototype role models, or constitute independent external acceptance.

---

## 1. Finding matrix

| Finding ID | Category / Title | Severity | Disposition |
|---|---|---|---|
| `M01-R01` | Rolling session `expiresAt` extended 12h absolute lifetime (`rememberMe: false` allowed 24h) | High | Confirmed defect — remediated & regression tested |
| `M01-R02` | `mfaVerifiedAt` inferred from `twoFactorEnabled`; Better Auth allowed `trustDevice`, self-disable, OTP fallback, and session-cookie direct step-up | High | Confirmed defect — remediated & regression tested |
| `M01-R03` | Pre-transaction authorization without inside-tx lock/revalidation; opposite lock order between grant/policy reduction and proposal approval | High | Confirmed defect — remediated & regression tested |
| `M01-R04` | Non-atomic `verifyStepUpMfa` failure counter lost concurrent updates and converted infrastructure errors into `INVALID_MFA_CODE` | High | Confirmed defect — remediated & regression tested |
| `M01-R05` | Denied security audit events written inside rolled-back transactions; expired proposal update rolled back on throw | High | Confirmed defect — remediated & regression tested |
| `M01-R06` | `bootstrapOwner` lacked one-time enforcement across emails, advisory concurrency lock, and strict password/MFA input validation | High (ops/code-path; not HTTP-exposed) | Confirmed defect — remediated & regression tested |
| `M01-R07` | Runtime env config defaulted production to HTTP loopback, lacked secret/origin validation, and trusted raw `X-Forwarded-For` headers | Medium–High | Confirmed defect — remediated & regression tested |
| `M01-R08` | Frontend prototype (`Owner`/`Admin`/`Staff`) vs M01 6-role production matrix (`owner`/`admin`/`chief`/`editor`/`reporter`/`marketing`) | Product-contract alignment | Preserved untouched per scope; owner decision required before M02 |
| `M01-A01` | Delegated `Admin` could send `grants: []` (or partial lower grants) to wipe/suspend `Owner`/`Chief`/`Admin` or cross-desk grants | High | Confirmed additional defect — remediated & regression tested |
| `M01-A02` | `listAuditEvents` allowed `editor` (`own`), `chief` (`editorial`), and desk `admin` (`scoped`) to read global org audit history | High | Confirmed additional defect — remediated & regression tested |
| `M01-A03` | Better Auth `/get-session` and session endpoints accepted `revokedAt != null`, idle-expired, stale-epoch, or suspended sessions; direct `/two-factor/verify-*` HTTP calls skipped step-up lockout | High | Confirmed additional defect — remediated & regression tested |
| `M01-A04` | `createInvitation` and `putUserGrants` lacked duplicate `(role, scopeKey)` check; `grant_set` reduction hardcoded `version: 2` instead of `version + 1` | Low | Confirmed minor defect — remediated & regression tested |

---

## 2. Preliminary findings analysis (`M01-R01` – `M01-R08`)

### M01-R01 — Absolute session lifetime
- **Severity:** High
- **Requirement reference:** `docs/security/SECURITY_BLUEPRINT.md`, `docs/architecture/RBAC_MATRIX.md` ("Idle 30 min/absolute 12h proposed"), `SESSION_ABSOLUTE_LIFETIME_MS` (`43_200_000` ms).
- **Exact file and line references:**
  - `packages/auth/src/better-auth.ts` (`session` config & `databaseHooks.session.create.before`: updated at lines 215–252, 412–474; `getStoredSessionStatus`: lines 99–134)
  - `packages/auth/node_modules/better-auth/dist/api/routes/session.mjs:180-223` & `dist/db/internal-adapter.mjs:341`
  - `packages/db/src/schema/auth.ts:76` & `infra/postgres/migrations/002-m01-auth-rbac.sql:46,62`
  - `packages/domain/src/authz.ts:311,409-416`
  - `packages/auth/src/service.ts:116,1273-1274,1323-1335`
- **Reproduction evidence:** Verified in Better Auth `1.7.29` `session.mjs:180-223` that `getSession()` slides `sessions.expiresAt` forward to `Date.now() + expiresIn` whenever `now >= expiresAt - expiresIn + updateAge` (`300s`), and `internal-adapter.mjs:341` sets `expiresAt = 86400s` (24h) when `rememberMe: false` is sent to `/api/auth/sign-in/email`.
- **Root cause:** `private_core.sessions` had only mutable `expires_at`, Better Auth `disableSessionRefresh` was unset, `databaseHooks.session.create.before` did not anchor `expiresAt` to 12h when `dontRememberMe` was passed, and `switchActiveRole` reused mutable `expiresAt`.
- **Exploitability:** Any staff session hitting `/api/v1/me` or `/api/auth/get-session` at least once every 30 minutes could keep an authenticated session alive indefinitely beyond 12 hours, or obtain a 24-hour cookie via `rememberMe: false`.
- **Remediation:** Added immutable `absolute_expires_at` (`timestamptz NOT NULL`) to `private_core.sessions` (`002-m01-auth-rbac.sql`, `schema/auth.ts`), enabled `disableSessionRefresh: true` in `createCmsAuth`, anchored and clamped both `expiresAt` and `absoluteExpiresAt` to `now + 12h` on session creation (and rejected `replaceSession` if past `absoluteExpiresAt`), enforced `absoluteExpiresAt <= now` in `validateSessionState` and `getStoredSessionStatus`, and preserved immutable `absoluteExpiresAt` while clamping `Max-Age` in `switchActiveRole`.
- **Regression test evidence:** `tests/m01-domain-authz.test.ts` and `tests/m01-security-audit.test.ts` (`M01-R01`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R02 — MFA verification assurance
- **Severity:** High
- **Requirement reference:** `SECURITY.md`, `docs/architecture/RBAC_MATRIX.md`, `docs/security/SECURITY_TEST_PLAN.md` (`SEC-01`, `SEC-02`), `STEP_UP_FRESHNESS_WINDOW_MS`.
- **Exact file and line references:**
  - `packages/auth/src/better-auth.ts` (`twoFactor` options lines 79–91, `hooks.before` lines 277–393, `databaseHooks.session.create.before` lines 412–474)
  - `packages/auth/node_modules/better-auth/dist/plugins/two-factor/index.mjs:241-312` & `verify-two-factor.mjs:43-61`
- **Reproduction evidence:** Previously `databaseHooks.session.create.before` set `mfaVerifiedAt: session.mfaVerifiedAt ?? (user.twoFactorEnabled ? now : null)`. Additionally, Better Auth's `twoFactor` plugin allowed `trustDevice: true` (30-day bypass cookie), `/two-factor/disable`, and `/two-factor/verify-*` directly with an active session (skipping `verifyStepUpMfa`).
- **Root cause:** Inference of step-up verification timestamp from enrollment status (`twoFactorEnabled`), combined with unblocked Better Auth `twoFactor` endpoints (`/two-factor/disable`, `trustDevice`, OTP endpoints).
- **Exploitability:** Re-creation (`replaceSession`) of a session whose `mfaVerifiedAt` was `null`, or password sign-in via `trust_device`, automatically minted a fresh 5-minute `mfaVerifiedAt = now` without an MFA verification event; any user could also call `POST /api/auth/two-factor/disable` with password to drop mandatory MFA.
- **Remediation:** Replaced inference in `databaseHooks.session.create.before` so `mfaVerifiedAt` is set to `now` **only** when `context.path` is `/two-factor/verify-totp` or `/two-factor/verify-backup-code`; otherwise explicit `mfaVerifiedAt` (`null` or expired `Date`) is preserved without reset, defaulting to `null`. Blocked `/two-factor/disable`, OTP methods, `trustDevice: true`, `trust_device` cookie handling on `/sign-in/email`, and external HTTP `/two-factor/verify-*` calls when `twoFactorEnabled === true`.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R02`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R03 — Transactional authorization and concurrency
- **Severity:** High
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md` ("Every action verifies session, grant, authz epoch and object scope; transaction rechecks critical authorization", "Transaction locks account and affected grants...").
- **Exact file and line references:**
  - `packages/auth/src/service.ts` (`lockAndAuthorizeInTx`: lines 243–363; `createInvitation`: lines 625–767; `verifyStepUpMfa` commit tx: lines 1122–1168; `switchActiveRole`: lines 1211–1339; `proposeOrApplyGrantChange`: lines 1348–1607; `proposeOrApplyAccountPolicyChange`: lines 1609–1897; `approveAuthorizationChange`: lines 1899–2332)
- **Reproduction evidence:** Verified via two-connection PostgreSQL lock test in `tests/m01-security-audit.test.ts` (`M01-R03`): previously `createInvitation`, `proposeOrApplyGrantChange`, `proposeOrApplyAccountPolicyChange`, and `approveAuthorizationChange` ran `authorizeCmsOperation` before opening `db.transaction` and never locked/re-read actor `users`, `sessions`, or `activeGrant` inside `tx`. Additionally, `approveAuthorizationChange` locked `authorization_changes` before `users`, the opposite lock order from grant/policy reductions (`users` -> `authorization_changes`).
- **Root cause:** TOCTOU separation between pre-transaction context load and transaction commit, plus inconsistent table lock acquisition order.
- **Exploitability:** An actor whose account was suspended, grant revoked, epoch bumped, or session rotated between `requireAuthenticatedSession` and mutation commit could still create invitations, propose grants/policies, or approve escalations; concurrent reduction and approval risked PostgreSQL `40P01` deadlocks.
- **Remediation:** Added `lockAndAuthorizeInTx` enforcing a strict global lock hierarchy (`users` ordered by ascending UUID -> `sessions` -> `role_grants` ordered by ascending UUID -> `authorization_changes`), re-evaluating `authorizeAction` against locked live rows inside the transaction for every privileged mutation.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R03`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R04 — Atomic MFA lockout
- **Severity:** High
- **Requirement reference:** `docs/security/SECURITY_TEST_PLAN.md` (`SEC-01`), NIST SP 800-63B consecutive failed MFA throttling.
- **Exact file and line references:**
  - `packages/auth/src/service.ts` (`verifyStepUpMfa`: lines 934–1176)
  - `packages/auth/node_modules/@better-auth/drizzle-adapter/dist/index.mjs:499-539` & `better-auth/dist/plugins/two-factor/backup-codes/index.mjs:222-235`
- **Reproduction evidence:** Confirmed `verifyStepUpMfa` read `twoFactorRow.failedVerificationCount` before calling Better Auth and later executed non-atomic `set({ failedVerificationCount: twoFactorRow.failedVerificationCount + 1 })`, while catching all non-`AuthHttpError` exceptions (including DB errors) as `INVALID_MFA_CODE`. Also verified Better Auth's sign-in `incrementOne` IS atomic in PostgreSQL and backup-code consumption uses compare-and-swap on `backupCodes`, whereas Better Auth skips its own lockout when `isSignIn === false` (active session).
- **Root cause:** JS read-modify-write race on `auth_two_factors.failed_verification_count` and indiscriminate catch block.
- **Exploitability:** Concurrent wrong step-up attempts overwrote each other's increments (bypassing the 5-attempt lockout); infrastructure faults falsely incremented lock counters and misreported 5xx failures as `401 INVALID_MFA_CODE`.
- **Remediation:** Lazily cleared expired locks atomically (`locked_until <= now`), distinguished Better Auth invalid-code `APIError` (`INVALID_CODE` / `INVALID_BACKUP_CODE` / 401), backup-code `409` conflict, `429` rate limits, and unexpected infrastructure faults (`503 MFA_UNAVAILABLE` without counter increment), and used a single atomic PostgreSQL `UPDATE ... SET failed_verification_count = CASE ... + 1, locked_until = CASE ... RETURNING` expression. Re-verified session state inside the reset/stamp transaction.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R04 & M01-R05`) — 5 concurrent failed attempts hit count=5 and `lockedUntil`, expired lock resets, concurrent backup-code consumption yields 1 success + 1 failure, simulated infra error throws `503 MFA_UNAVAILABLE` with 0 failure increment.
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R05 — Denied-operation audit durability
- **Severity:** High
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md` ("Audit requester/approver/target... outcome, epoch and request ID, without secret values"), `M01` `AUTH-05`.
- **Exact file and line references:**
  - `packages/auth/src/service.ts` (`recordAuditFailClosed`: lines 229–241; sentinel return + post-tx `recordAuditFailClosed(deps.db, ...)` across lines 521–524, 756–760, 919–922, 1165–1168, 1317–1321, 1598–1603, 1888–1893, 2323–2327)
- **Reproduction evidence:** Previously `switchActiveRole`, `proposeOrApplyGrantChange`, `proposeOrApplyAccountPolicyChange`, and `approveAuthorizationChange` called `recordAuthAuditEvent(tx, { outcome: "denied" })` immediately before throwing inside `deps.db.transaction`, causing PostgreSQL to roll back the denial audit row. Additionally, `approveAuthorizationChange` wrote `decision: 'expired'` inside `tx` before throwing `PROPOSAL_EXPIRED`, rolling back the expiry update.
- **Root cause:** Writing denial telemetry inside the aborted business transaction rather than an independent transaction boundary.
- **Exploitability:** Security-relevant denials (self-approval, fixed-role switch attempts, unauthorized delegation) left zero persisted forensic record in `audit.audit_events`.
- **Remediation:** Refactored transactional rejections to return a non-mutating sentinel so the business transaction makes zero unauthorized changes, while committing denied audit rows via independent `recordAuditFailClosed(deps.db, ...)` before throwing. Committed `decision: 'expired'` + audit on expired proposals prior to throwing `409 PROPOSAL_EXPIRED`. Preserved atomic `tx` audit coupling for allowed state changes so audit unavailability rolls back business mutations (`503 AUDIT_UNAVAILABLE`). Zero secrets or codes appear in errors or audit payloads.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R04 & M01-R05`) — verifies persisted `denied` audit row after rejected `switchActiveRole` and full transaction rollback on simulated audit outage.
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R06 — Owner bootstrap lifecycle
- **Severity:** High (code-path provisioning invariant; not exposed on any HTTP route)
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md` ("First Owner bootstrap out-of-band audited; if independent Owner unavailable, elevation waits for separately authorized recovery procedure, never hidden bypass").
- **Exact file and line references:**
  - `packages/auth/src/service.ts:402-529`, `packages/validation/src/authz.ts:20-35`, `apps/cms/src/app/api/**`
- **Reproduction evidence:** Inspected `bootstrapOwner` and all routes under `apps/cms/src/app/api/**`. No public/HTTP route exposes `bootstrapOwner`. However, `bootstrapOwner` previously only checked `eq(users.email, normalizedEmail)` without checking if an owner/user already existed, had no concurrency lock, and lacked input validation (`password >= 12`, valid email, non-empty `totpSecret` and `backupCodes`).
- **Root cause:** Email-only uniqueness check instead of global one-time initialization lock + Zod input schema.
- **Exploitability:** Any internal caller or script with access to `bootstrapOwner` could repeatedly provision additional switch-eligible `owner` accounts with arbitrary emails or weak passwords, bypassing dual-owner controls.
- **Remediation:** Enforced strict `bootstrapOwnerSchema` (`422 VALIDATION_ERROR`), acquired transaction-scoped PostgreSQL advisory lock `pg_advisory_xact_lock(72819401)`, checked for any existing row in `private_core.users`, rejected subsequent/concurrent calls with `409 BOOTSTRAP_ALREADY_INITIALIZED`, and recorded durable `denied` audit events.
- **Regression test evidence:** `tests/m01-auth-rbac.test.ts` and `tests/m01-security-audit.test.ts` (`M01-R06`) verify invalid inputs, sequential repeat rejection, and concurrent race serialization (`1` success, `1` `409`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R07 — Runtime configuration and secure cookies
- **Severity:** Medium–High
- **Requirement reference:** `docs/security/SECURITY_BLUEPRINT.md`, `SECURITY.md`, HTTP transport security & deployment isolation.
- **Exact file and line references:**
  - `apps/cms/src/lib/runtime.ts:24-92`, `packages/auth/src/security.ts:40-189`, `packages/auth/src/better-auth.ts:70-80,253-275`, `apps/cms/src/app/api/v1/session/active-role/route.ts:11-15`
- **Reproduction evidence:** Previously `createCmsRuntimeFromEnv` defaulted `CMS_BASE_URL` to `http://127.0.0.1:3002` even when `NODE_ENV=production`, accepted `http://` for non-loopback hosts, accepted single-character secrets, passed wildcard `CMS_TRUSTED_ORIGINS` unchecked into Better Auth, left Better Auth's default `x-forwarded-for` rate-limit extraction enabled, and read raw `x-forwarded-for` directly in `/api/v1/session/active-role`.
- **Root cause:** Missing runtime/startup configuration validation and implicit proxy header trust.
- **Exploitability:** Misconfigured deployments could serve unencrypted HTTP CMS cookies without `Secure`, accept weak HMAC secrets or wildcard `Origin` headers, or allow attackers to bypass IP rate-limiting via spoofed `X-Forwarded-For` headers.
- **Remediation:** Implemented `validateCmsAuthConfig` (enforced in both `createCmsRuntimeFromEnv` and `createCmsAuth`) requiring `>= 32` high-entropy secrets, strict wildcard-free origins, HTTPS on all non-loopback hosts, explicit HTTPS `CMS_BASE_URL` + `Secure` cookies in production (preserving loopback HTTP for local development), explicit `CMS_TRUST_PROXY_HEADERS === "true"` opt-in (default `false`) disabling Better Auth's `x-forwarded-for` lookup unless explicitly enabled, and `resolveTrustedClientIp` in `active-role/route.ts`.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R07`) and `grep` verification of zero CMS secret/auth/DB imports in `apps/portal` and `apps/worker`.
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-R08 — Production role contract discrepancy
- **Severity:** Product-contract alignment (informational blocker before M02)
- **Requirement reference:** `docs/design/FRONTEND_PROTOTYPE_PLAN.md` (`FE-02` R09), `docs/architecture/RBAC_MATRIX.md`.
- **Exact file and line references:** `apps/demo` (`Owner`/`Admin`/`Staff` role representation) vs `packages/domain/src/authz.ts:1-8` (`owner`, `admin`, `chief`, `editor`, `reporter`, `marketing`).
- **Evidence:** Confirmed both role models coexist separately: `apps/demo` remains isolated from production `@ibb/*` auth/DB packages per `check:demo-isolation`.
- **Remediation:** Neither model altered per M01 review scope; documented as an explicit owner product-contract decision required before M02 (`CMS Workspace`) integration.
- **Final disposition:** Preserved untouched — documented alignment item for owner decision before M02.

---

## 3. Additional security findings beyond preliminary list (`M01-A01` – `M01-A04`)

### M01-A01 — Delegated `Admin` grant wipe / upward revocation (`validateDelegatedGrantChange`)
- **Severity:** High
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md` lines 6 & 45 ("Admin grant management limited to explicitly delegated scopes and allowed lower roles... No self-grant or equal/higher grant management by A").
- **Exact file and line references:** `packages/domain/src/authz.ts:654-738`, `packages/auth/src/service.ts:1415-1421,2144-2150`.
- **Reproduction evidence:** Submitting `grants: []` (or omitting higher-role/cross-desk grants) in `PUT /api/v1/users/:id/grants` caused `validateDelegatedGrantChange` to loop zero times over `proposedGrants` and return `{ allowed: true }`, allowing a desk `Admin` to trigger `isGrantSetReductionOnly` and suspend `Owner`/`Chief`/`Admin` accounts or strip cross-desk grants.
- **Remediation:** Passed live `currentGrants` into `validateDelegatedGrantChange` and blocked `admin` actors from managing `owner`/`admin` tiers or adding/removing any grant with `ROLE_RANK >= chief` or outside `actorGrant.scopeKey`.
- **Regression test evidence:** `tests/m01-domain-authz.test.ts` and `tests/m01-security-audit.test.ts` (`Section 4`, exercising real `putGrantsRoute`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-A02 — Over-broad audit visibility for `editor`, `chief`, and desk `admin`
- **Severity:** High
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md` line 37 (`system.health/audit.read`: `O scoped`, `A scoped`, `C editorial`, `E own`, `R own`, `M own`).
- **Exact file and line references:** `packages/auth/src/service.ts:2334-2401`.
- **Reproduction evidence:** Previously `isOwnOnly` listed only `reporter` and `marketing`, returning every org-wide audit row (including `user.bootstrap_owner` and Owner account-policy approvals) to `editor`, `chief`, and desk-scoped `admin`.
- **Remediation:** Restricted `editor` alongside `reporter`/`marketing` to `own` (`actorUserId = ctx.actor.id`), restricted `chief` to own + editorial target types (`article`, `media`, `taxonomy`, `layout`, `complaint`, `legal`, `editorial_profile`), and restricted desk-scoped `admin` to own + matching `scopeKey` metadata.
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`Section 4`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-A03 — Better Auth session lifecycle parity & direct HTTP step-up bypass
- **Severity:** High
- **Requirement reference:** `docs/architecture/RBAC_MATRIX.md`, `SECURITY_TEST_PLAN.md` (`SEC-01`, `SEC-02`).
- **Exact file and line references:** `packages/auth/src/better-auth.ts:99-134,277-409`.
- **Reproduction evidence:** Better Auth's built-in `/get-session`, `/update-session`, `/change-password`, `/two-factor/*`, and session management endpoints only check `sessions.expiresAt` and skip `revokedAt`, idle timeout, `authzEpoch`, and `user.status`; furthermore, Better Auth's `totp` & `backup-code` plugins skip lockout when `session` already exists.
- **Remediation:** Added `hooks.before` and `hooks.after` (for HTTP requests) enforcing `getStoredSessionStatus` (`revokedAt === null`, `absoluteExpiresAt > now`, `lastActivityAt` within 30m idle window, `authzEpoch` match, `user.status === 'active'`), enforced clock-aware pre-check of `lockedUntil` during sign-in challenges, and blocked external HTTP `/two-factor/verify-*` when `twoFactorEnabled === true` (requiring `/api/v1/session/step-up`).
- **Regression test evidence:** `tests/m01-security-audit.test.ts` (`M01-R01`, `M01-R02`, `Section 4` via `betterAuthGetRoute` / `betterAuthPostRoute`).
- **Final disposition:** Confirmed defect — remediated and verified locally.

### M01-A04 — Duplicate grant entries & hardcoded grant version on reduction
- **Severity:** Low
- **Requirement reference:** `infra/postgres/migrations/002-m01-auth-rbac.sql:34-36`, optimistic concurrency versioning.
- **Exact file and line references:** `packages/validation/src/authz.ts:20-29,57-76,120-126`, `packages/auth/src/service.ts:606-618,1356-1368,1445`.
- **Remediation:** Rejected duplicate `(role, scopeKey)` entries with clean `422` validation/domain errors instead of PostgreSQL unique index `500` errors, and replaced hardcoded `version: 2` in `proposeOrApplyGrantChange` reduction with `existingRow.version + 1`.
- **Final disposition:** Confirmed minor defect — remediated and verified locally.

---

## 4. Controls verified sound without material defect

- **Public signup disablement:** `disableSignUp: true` in `createCmsAuth` verified returning `>= 400` on `/api/auth/sign-up/email`.
- **Invitation secrecy & replay lock:** Invitations store SHA-256 `token_hash` only (`private_core.user_invitations`) and lock with `FOR UPDATE`; expired, revoked, or re-accepted tokens fail cleanly and are now audited.
- **Request validation & mass assignment:** Strict Zod schemas (`@ibb/validation`) reject unknown keys (`422`) across CMS v1 API routes; Better Auth `additionalFields` mark `status`, `accountTier`, `switchEligible`, `homeGrantId`, `authzEpoch`, `version`, `activeGrantId`, `mfaVerifiedAt`, `absoluteExpiresAt`, `revokedAt` as `input: false`.
- **CSRF / Origin / Cache & Security headers:** `assertSameOriginAndCsrf` validates `Sec-Fetch-Site` and `Origin`/`Referer` against concrete allowlist origins on all mutating HTTP verbs; `http.ts`, `[...all]/route.ts`, and `apps/cms/next.config.ts` enforce `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.
- **PostgreSQL privilege isolation & `SECURITY DEFINER` safety:** `002-m01-auth-rbac.sql` assigns ownership to non-login roles (`core_owner`, `audit_owner`), locks `audit.record_auth_event` `search_path = pg_catalog, audit`, denies `UPDATE`/`DELETE`/`TRUNCATE` on `audit.audit_events` to `cms_runtime`, denies `SELECT` on `audit.audit_events` to `audit_writer`, and denies all M01 private/audit schema access (`SQLSTATE 42501`) to `portal_reader` and `worker_publisher`.
- **Application & demo isolation:** Verified zero references to `@ibb/auth`, `CMS_AUTH_SECRET`, `BETTER_AUTH_SECRET`, or `CMS_RUNTIME_DATABASE_URL` in `apps/portal` and `apps/worker`; `check:demo-isolation` passes.

---

## 5. Final Security Closeout (`F01` – `F04`, verified review HEAD `a0d35a297ac0c50bd2d268972f4c4ebee3cc5d5d`)

### F01 — Authorization time after transaction lock acquisition
- **Disposition:** Confirmed defect — remediated and verified.
- **Exact source references:**
  - `packages/auth/src/service.ts:186-228` (`requireAuthenticatedSession` monotonic `lastActivityAt`), `249-367` (`lockAndAuthorizeInTx` post-lock `authNow`), `697-700` (`createInvitation` post-lock `expiresAt`), `826-880` (`acceptInvitation` post-lock `txNow`), `1303-1445` (`switchActiveRole`), `1466-1680` (`proposeOrApplyGrantChange`), `1716-1988` (`proposeOrApplyAccountPolicyChange`), `1994-2445` (`approveAuthorizationChange`).
- **Applicable requirement:** `docs/architecture/RBAC_MATRIX.md` ("Every action verifies session, grant, authz epoch and object scope; transaction rechecks critical authorization"), strict 12h absolute / 30m idle lifetime and 5m step-up MFA enforcement.
- **Reproduction evidence:** `lockAndAuthorizeInTx` previously passed `ctx.now` (captured before `FOR UPDATE` locks) into `authorizeAction`/`validateSessionState`. When a concurrent DB connection held a `FOR UPDATE` lock on `private_core.users` or `private_core.authorization_changes` while server clock crossed the 5-minute step-up boundary, 12-hour absolute expiry, or proposal `expiresAt`, the waiting transaction could evaluate stale `ctx.now` and succeed after actual expiration. Furthermore, `requireAuthenticatedSession` executed non-monotonic `last_activity_at = now` updates under concurrent requests.
- **Minimal remediation:**
  - Updated `requireAuthenticatedSession` (`service.ts:211-220`) to update `lastActivityAt` monotonically via `GREATEST(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)` and return the resulting timestamp.
  - Updated `lockAndAuthorizeInTx` (`service.ts:323-366`) to capture fresh `const authNow = nowFn()` AFTER acquiring all `FOR UPDATE` row locks (`users`, `sessions`, `roleGrants`), evaluate `authorizeAction`/`validateSessionState` against `authNow`, and return `now: authNow` to callers.
  - Updated all locked mutations (`createInvitation`, `acceptInvitation`, `switchActiveRole`, `proposeOrApplyGrantChange`, `proposeOrApplyAccountPolicyChange`) to consume post-lock `authz.now` / `txNow`.
  - In `approveAuthorizationChange`, after locking `changeRow` and `liveGrantRows` (`FOR UPDATE`), captured fresh `decisionNow = nowFn()` (`postLockDecision`), revalidated `roles.manage` + fresh step-up + session lifetime, and evaluated `changeRow.expiresAt <= decisionNow` using `decisionNow`. Preserved existing deterministic lock ordering (`users` sorted -> `sessions` -> `roleGrants` sorted -> `authorizationChanges` -> target `liveGrantRows`).
- **Focused regression tests:** `tests/m01-security-audit.test.ts` (`M01-F01`) using controlled clock + separate `cmsConn2Pool` `FOR UPDATE` lock waits proving denial of expired absolute session (`401 SESSION_EXPIRED`), expired step-up (`403 STEP_UP_REQUIRED`), expired proposal (`409 PROPOSAL_EXPIRED` + durable `expired` row), clamped near-expiry role switching (`Max-Age=1`), and monotonic `lastActivityAt`.
- **Residual risk:** Low; `authorizeCmsOperation` and read-only `authorizeScopedObjectAccess` execute outside write transactions using request-time `ctx.now`, which matches non-transactional read checks.

### F02 — Owner invitation and privileged account provisioning
- **Disposition:** Confirmed bypass defect on invitations (remediated); Owner bootstrap confirmed strictly one-time; open product-contract decision documented for provisioning additional Owners beyond initial bootstrap.
- **Exact source references:**
  - `packages/auth/src/service.ts:402-565` (`bootstrapOwner`), `569-820` (`createInvitation`), `826-925` (`acceptInvitation`).
- **Applicable requirement:** `docs/architecture/API_CONTRACT.md:58` ("Invitations default to fixed account unless approved account policy permits switching; bootstrap Owner is separately audited"), `docs/architecture/RBAC_MATRIX.md:45` ("Only an Owner operating in active Owner grant can propose tier/eligibility/home-grant changes for another account. A distinct authorized Owner approves any increase in authority after fresh MFA... First Owner bootstrap out-of-band audited; if independent Owner unavailable, elevation waits for separately authorized recovery procedure, never hidden bypass").
- **Reproduction evidence:**
  - `bootstrapOwner` acquires `pg_advisory_xact_lock(72819401)`, checks global user count `> 0`, refuses repeated or concurrent bootstrap with `409 BOOTSTRAP_ALREADY_INITIALIZED`, and has zero HTTP route exposure.
  - However, `createInvitation` and `acceptInvitation` previously allowed an Owner (or single compromised Owner session) to directly create an account with `accountTier: "owner"`, `owner` role grants, or `switchEligible: true` without independent dual-Owner `approveAuthorizationChange`.
- **Minimal remediation:**
  - Enforced inside `createInvitation` (`service.ts:756-805`) and `acceptInvitation` (`service.ts:862-887`):
    - Inviting or accepting `accountTier === "owner"` or any grant containing `role === "owner"` is rejected (`403 DELEGATION_DENIED` on create, `403 APPROVAL_REQUIRED` on accept) with durable `denied` audit logging.
    - Inviting or accepting `switchEligible: true` is rejected (`403 APPROVAL_REQUIRED` for Owner; `403 DELEGATION_DENIED` for Admin) with durable `denied` audit logging so invitations are strictly fixed (`switchEligible: false`) and switch eligibility requires an independently approved `account_policy` proposal (`proposeOrApplyAccountPolicyChange` + `approveAuthorizationChange`).
  - Expired or revoked invitations continue to be locked `FOR UPDATE` and rejected (`400 INVALID_INVITATION`) with `denied` audit logging.
- **Product-contract decision required (not invented in code):** Because `bootstrapOwner` provisions only 1 initial Owner and `createInvitation` now prohibits minting `owner` accounts without independent approval, onboarding a 2nd Owner from a 1-Owner deployment (e.g., initial out-of-band multi-Owner ceremony vs an explicit quorum recovery path when `< 2` active Owners exist) requires a formal client/product decision before production rollout or M02 integration (`RBAC_MATRIX.md:45` recovery clause preserved).
- **Focused regression tests:** `tests/m01-security-audit.test.ts` (`M01-F02`) verifying one-time `bootstrapOwner`, denial of `owner` tier/role and `switchEligible: true` invitations (`createInvitation` & `acceptInvitation`), revoked/expired invitation rejection, and durable `denied` audit records. Also updated test helpers in `tests/m01-auth-rbac.test.ts` and `tests/m01-security-audit.test.ts` to seed synthetic 2nd Owners directly in test PostgreSQL fixtures and promote `chief` switch eligibility via real dual-Owner approval.
- **Residual risk:** Initial multi-Owner onboarding / Owner quorum recovery remains an explicit pre-production governance item (`CLIENT_OPEN_ITEMS.md` / owner sign-off).

### F03 — Authorization change rejection scope
- **Disposition:** Confirmed defect — remediated and verified.
- **Exact source references:**
  - `packages/auth/src/service.ts:1994-2245` (`approveAuthorizationChange`), `packages/domain/src/authz.ts:654-743` (`validateDelegatedGrantChange`).
- **Applicable requirement:** `docs/architecture/RBAC_MATRIX.md:45`, `docs/architecture/API_CONTRACT.md:10` ("independent authorized approver; Owner only for account policy; not requester/subject", desk/tier delegation boundaries).
- **Reproduction evidence:** `approveAuthorizationChange` handled `if (input.decision === "rejected")` at lines 2057–2089 BEFORE loading `targetRow`, validating `VERSION_CONFLICT`, locking `liveGrantRows`, or calling `validateDelegatedGrantChange`. Consequently, a desk `Admin` could reject pending `grant_set` proposals belonging to another desk or targeting `Chief`/`Admin`/`Owner` accounts, bypassing delegation scope.
- **Minimal remediation:**
  - Moved `targetRow` lookup (`404`), `liveGrantRows` `.for("update")` lock, post-lock expiration/epoch/step-up recheck (`decisionNow`), `VERSION_CONFLICT` (`409`), and `grant_set` `validateDelegatedGrantChange` checks (`403 DELEGATION_DENIED`) BEFORE `if (input.decision === "rejected")` (`service.ts:2115-2218`), and used accurate `authorization_change.reject` vs `authorization_change.approve` audit actions on both denials and allowed decisions (`service.ts:2002-2245`).
- **Focused regression tests:** `tests/m01-security-audit.test.ts` (`M01-F03`) covering cross-desk `Admin` rejection denial (`403`), `Admin` rejecting `Chief` tier proposal denial (`403`), requester/target self-rejection denial (`403 SELF_ACTION_DENIED`), replay denial (`409 APPROVAL_REPLAY`), proposal state preserved as `pending` on denial, durable `denied` audits, and valid independent rejection (`decision: "rejected"`).
- **Residual risk:** Low.

### F04 — Complete `better-auth@1.7.29` HTTP endpoint inventory & default-deny exposure
- **Disposition:** Confirmed hardening gap (partial `SESSION_PROTECTED_BA_PATHS` allowlist left unused Better Auth routes like `/update-user`, `/change-email`, `/delete-user`, `/two-factor/get-totp-uri`, social/password/verification routes unblocked by an explicit HTTP allowlist, and `/change-password` + `/two-factor/generate-backup-codes` lacked explicit 5m step-up checks) — remediated and verified.
- **Exact source references:**
  - `packages/auth/src/better-auth.ts:46-165` (`BETTER_AUTH_ALLOWED_ENDPOINTS`, `BETTER_AUTH_DISABLED_PATHS`, `isAllowedBetterAuthHttpRequest`), `284` (`disabledPaths`), `419-535` (`hooks.before` allowlist + session/2FA/step-up policy), `apps/cms/src/app/api/auth/[...all]/route.ts:17-24` (catch-all HTTP default-deny filter), `packages/auth/node_modules/better-auth/dist/api/index.mjs:115-148`, `packages/auth/node_modules/better-auth/dist/plugins/two-factor/**`.

#### Full `better-auth@1.7.29` Endpoint Inventory (`39` installed routes: `31` core + `8` twoFactor plugin)

| Better Auth Path | Classification | Policy & Verification |
|---|---|---|
| `/ok`, `/error` | Public health/error entrypoint | Allowed `GET`; no PII leaked; security + `no-store` headers enforced by catch-all route |
| `/sign-in/email` | Public authentication entrypoint | Allowed `POST`; rate-limited (5/60s); `disableSignUp: true`; strips incoming `trust_device` cookie; locked TOTP pre-checked |
| `/two-factor/enable` | MFA enrollment entrypoint | Allowed `POST` with live authenticated session; blocks `method: "otp"` and blocks already-enrolled (`twoFactorEnabled: true` -> `403 MFA_ALREADY_ENABLED`) |
| `/two-factor/verify-totp`, `/two-factor/verify-backup-code` | MFA challenge / initial enrollment verification | Allowed `POST`; blocks `trustDevice: true` (`403`); checks `lockedUntil`; blocks external HTTP once `twoFactorEnabled: true` (`403 USE_STEP_UP_ENDPOINT`) |
| `/get-session` | Protected authenticated operation (read) | Allowed `GET`; `hooks.after` strips inactive/expired/idle/revoked/stale-epoch/suspended/invalid-grant sessions to `null` |
| `/sign-out` | Protected authenticated operation | Allowed `POST`; enforces live session status when session cookie provided |
| `/list-sessions`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions` | Protected authenticated operation (session mgmt) | Allowed (`GET` / `POST`); `hooks.before` enforces `status.live` (`401 SESSION_INVALID`) + `requireTwoFactor` (`403 MFA_REQUIRED`) |
| `/change-password`, `/two-factor/generate-backup-codes` | Protected authenticated operation (high-sensitivity) | Allowed `POST`; `hooks.before` enforces `status.live` + `requireTwoFactor` + `requireStepUp` (`mfaVerifiedAt <= 5m` -> `403 STEP_UP_REQUIRED`) |
| `/sign-up/email` | Explicitly disabled | In `BETTER_AUTH_DISABLED_PATHS`, `disableSignUp: true`, catch-all `404`, `hooks.before` `403` |
| `/sign-in/social`, `/callback/:id`, `/link-social`, `/unlink-account`, `/list-accounts`, `/get-access-token`, `/refresh-token`, `/account-info` | Explicitly disabled (no OAuth/social providers configured) | In `BETTER_AUTH_DISABLED_PATHS` (`404`) + catch-all default-deny (`404`) + `hooks.before` (`403`) |
| `/update-user`, `/update-session`, `/change-email`, `/verify-email`, `/send-verification-email`, `/delete-user`, `/delete-user/callback` | Explicitly disabled (prevent un-audited profile/account/email/session mutation) | In `BETTER_AUTH_DISABLED_PATHS` (`404`) + catch-all default-deny (`404`) + `hooks.before` (`403`) |
| `/request-password-reset`, `/reset-password`, `/reset-password/:token`, `/set-password`, `/verify-password` | Explicitly disabled (unconfigured recovery / server-only routes) | In `BETTER_AUTH_DISABLED_PATHS` (`404`) + catch-all default-deny (`404`) + `hooks.before` (`403`) |
| `/two-factor/disable`, `/two-factor/get-totp-uri`, `/two-factor/send-otp`, `/two-factor/verify-otp` | Explicitly disabled (mandatory TOTP policy; prevents secret re-export or disabling MFA) | In `BETTER_AUTH_DISABLED_PATHS` (`404`) + catch-all default-deny (`404`) + `hooks.before` (`403`) |
| Any other plugin / unknown subpath | Unreachable (default-deny) | Rejected at `apps/cms/src/app/api/auth/[...all]/route.ts` (`404 ENDPOINT_NOT_FOUND`) and `hooks.before` (`403 OPERATION_FORBIDDEN`) |

- **Focused regression tests:** `tests/m01-security-audit.test.ts` (`M01-F04`) exercising `betterAuthGetRoute` & `betterAuthPostRoute` across all disabled paths (`404`), unknown paths (`404`), wrong methods (`404`), `/two-factor/enable` re-enrollment block (`403`), `/list-sessions` & `/change-password` MFA enrollment requirement (`403`), and `/two-factor/generate-backup-codes` & `/change-password` 5m step-up enforcement (`403` stale -> `200` fresh).
- **Residual risk:** Future Better Auth upgrades must re-audit `getEndpoints` against `BETTER_AUTH_ALLOWED_ENDPOINTS` (`14` allowed) and `BETTER_AUTH_DISABLED_PATHS` (`25` disabled). Any future password-recovery UX in M02+ requires separate threat modeling and explicit step-up/owner recovery design.

---

## 6. M01-RA — Production RBAC Alignment & Single-Owner Security Controls (2026-12-09)

> **Superseding note:** Sections 1–5 above document historical evidence captured prior to **M01-RA** when M01 used the six-role (`owner`/`admin`/`chief`/`editor`/`reporter`/`marketing`) and dual-Owner drafts. Per Decision Log **`D024`**, the product owner approved strictly three production roles (`owner`, `admin`, `staff`) with a single-Owner invariant, Owner-only role switching, fixed Admin/Staff accounts, and single-Owner + distinct eligible Admin confirmation governance. All `M01-R01`–`R07`, `M01-A01`–`A04`, and `M01-F01`–`F04` security controls remain active and verified under the aligned model.

### Resolution of M01-R08 (Product-Contract Discrepancy)
- **Disposition:** Resolved by product owner decision **`D024`** and implemented in **M01-RA (`RA-01`–`RA-07`)**.
- **Summary:** Eliminated `chief`, `editor`, `reporter`, and `marketing` from `packages/domain/src/authz.ts`, `packages/validation/src/authz.ts`, `packages/db/src/schema/auth.ts`, `infra/postgres/migrations/002-m01-auth-rbac.sql`, `packages/auth/src/**`, `apps/cms/src/app/api/**`, and all active architecture/security specifications. Rejected legacy role identifiers strictly fail-closed (`422` / `403`, never falling back to `staff`).

### Single-Owner Defense-in-Depth & Database Invariants (`RA-03`)
- **Migration policy verification:** Confirmed `git ls-tree main -- infra/postgres/migrations/` contains only `001-m00-privilege-probes.sql`; `002-m01-auth-rbac.sql` was unreleased and updated cleanly in place.
- **Database enforcement (`infra/postgres/migrations/002-m01-auth-rbac.sql`):**
  - Partial unique index `users_single_owner_idx` (`WHERE account_tier = 'owner'`) and `role_grants_single_active_owner_idx` (`WHERE role = 'owner' AND status = 'active'`).
  - `users_non_owner_switch_chk` (`CHECK (account_tier = 'owner' OR switch_eligible = false)`).
  - Trigger `role_grants_enforce_tier_invariants_trg` & `users_enforce_tier_invariants_trg` invoking `private_core.enforce_grant_tier_invariants()` (`SECURITY INVOKER` / `prosecdef = false`, `SET search_path = pg_catalog, private_core`, owned by `core_owner`, `REVOKE ALL ... FROM PUBLIC`) blocking `owner` grants on non-Owner accounts, `admin` grants on `staff` accounts, `staff` grants on `admin` accounts, invalid scope combinations, and demoting `users.account_tier` while an active `owner` grant (or incompatible active grant) exists. Note: `audit.record_auth_event(...)` (owned by `audit_owner`) is `SECURITY DEFINER` (`prosecdef = true`).
  - Added `private_core.system_initialization_state` (`SELECT`, `INSERT`, `UPDATE` for `cms_runtime`, no `DELETE`) to guarantee strictly one-time `bootstrapOwner` and permanent locking of `provisionFirstAdmin` once initialized.
  - Extended `user_invitations` (`approval_status`, `proposal_hash`, `requester_authz_epoch`, `approved_by_user_id`, `approved_by_grant_id`, `approved_at`, `decision_reason`) and `authorization_changes` (`proposed_tier IN ('admin','staff')`, `proposed_status`, strict non-Owner checks).

### Single-Owner Governance & Independent Confirmation Controls (`RA-04` / `RA-05`)
- **First-Admin provisioning ceremony (`provisionFirstAdmin`):** Out-of-band CLI/service entrypoint guarded by `pg_advisory_xact_lock(72819402)` + `system_initialization_state` + live Owner + zero-Admin DB verification. Fails permanently with `409 FIRST_ADMIN_ALREADY_PROVISIONED` (and durable `denied` audit) once an Admin has ever been initialized—even if all Admins are later suspended/revoked (requiring documented break-glass recovery). Never exposed over CMS HTTP routes.
- **Permission & scope separation (`RA-02`):**
  - `roles.manage` is exclusive to active `owner` grants; `governance.confirm` is a narrow confirmation permission exclusive to active `admin` grants and denied to `owner` and `staff`. Owner switching to `admin` cannot bypass distinct-actor identity checks (`requesterUserId !== actorUserId`).
  - Explicit case assignments (`caseAssigneeIds`) are required even for org-level `owner`/`admin` on `complaints.read`, `complaints.manage`, and `privacy.manage`.
  - Commercial module permissions (`ads.*`) require explicit `commercialAuthorized === true` + `commercialCampaignId` assignment and fail closed in M01 until M10 commercial assignment modules exist.
- **Two-step Admin invitations & authority changes:**
  - `createInvitation` (Owner + fresh MFA only): `staff` invitations issue an immediate single-use token (`201 Created`, `approvalStatus: "approved"`); `admin` invitations create a pending proposal with server-computed canonical `proposalHash`, omitting the raw token (`202 Accepted`, `approvalStatus: "pending"`). Inviting `owner` or `switchEligible: true` is denied (`403`).
  - `confirmAdminInvitation` (`/api/v1/users/invitations/[invitationId]/confirm`): Distinct active `admin` with fresh 5m MFA verifies `proposalHash`, requester Owner status, requester `authzEpoch`, and desk scope (`desk` Admin cannot confirm `org` or cross-desk Admin invitations), returning a generated single-use invitation token ONLY on approval, or durably marking `"rejected"` without minting a token. `acceptInvitation` re-verifies `approvalStatus === "approved"`, expiry, and `proposalHash` integrity before creating the fixed-role account.
  - `proposeOrApplyGrantChange` & `proposeOrApplyAccountPolicyChange`: Reject all Owner creation, second-Owner grant assignment, or sole-Owner suspension/revocation/demotion (`OWNER_PROTECTED`, `SINGLE_OWNER_VIOLATION`, `DELEGATION_DENIED`); apply pure reductions immediately (bumping `authzEpoch` and revoking sessions atomically) and stage Admin promotions/expansions/reactivations (`suspended -> active`) as hash-bound pending `authorization_changes` requiring distinct eligible `Admin` confirmation via `approveAuthorizationChange`.
  - **Snapshot-discovered global lock ordering (`F01`/`F03` preserved):** `approveAuthorizationChange` locks `users` (sorted UUIDs across `[actor, requester, target]`) -> `sessions` -> `role_grants` (sorted) -> `authorization_changes`, captures fresh post-lock server time, revalidates requester Owner status + `authzEpoch` + target state + desk scope on BOTH `approved` and `rejected` decisions, and persists denial audits independently of rolled-back transactions.
  - `revokeUserSessions` (`/api/v1/users/[id]/sessions/revoke`): Owner-only emergency revocation incrementing `authzEpoch` and revoking all target sessions with fresh MFA.

### Verification Summary (`RA-06` / `RA-07`)
- **Automated unit & PostgreSQL concurrency suites (`tests/m01-domain-authz.test.ts`, `tests/m01-auth-rbac.test.ts`, `tests/m01-security-audit.test.ts`):**
  - Verifies 3-role matrix & rejection of `chief`/`editor`/`reporter`/`marketing`, Owner-only role switching vs fixed `admin`/`staff` lockout, sole-Owner DB unique index & trigger blocks under concurrency, `provisionFirstAdmin` one-time lock & post-suspension lock, Admin invitation `202 -> confirm -> 201 -> accept` lifecycle, `proposalHash` tamper denial, Owner switch-to-Admin self-confirmation denial, desk-Admin org/cross-desk escalation denial, `suspended -> active` reactivation confirmation, and full preservation of `R01–R07` + `F01–F04` (`12h` absolute expiry, 5m step-up provenance, atomic MFA lockout, durable denied audits, and 14/25 Better Auth allow/deny HTTP routes).
- **Remaining risk & pre-M02 operational gate:** Operational recovery/ownership transfer procedures (sole-Owner hardware loss or all-Admin suspension break-glass ceremony) remain controlled out-of-band governance deliverables documented in `CLIENT_OPEN_ITEMS.md` (`C04`) and `RBAC_MATRIX.md`.

---

## 7. M01-RA Final Acceptance Closeout (`RA-F01` – `RA-F03`, verified review baseline `626ead2835b401c2806e371547a1e8a8c83ad6c5`)

### RA-F01 — Initialization state durability
- **Disposition:** Confirmed database-boundary gap — remediated and regression tested.
- **Exact source references:** `infra/postgres/migrations/002-m01-auth-rbac.sql` (`private_core.system_initialization_state`, `enforce_system_initialization_invariants()`, `system_initialization_state_invariants_trg`, `cms_runtime` table grants), `packages/db/src/schema/auth.ts` (`systemInitializationState`), `packages/auth/src/service.ts` (`bootstrapOwner`, `provisionFirstAdmin`).
- **Reproduction evidence:** Executing SQL via `cms_runtime` on baseline `626ead2` succeeded in resetting `first_admin_provisioned_at = NULL, first_admin_user_id = NULL` (`UPDATE`) and overwriting `owner_user_id` via `INSERT ... ON CONFLICT (singleton) DO UPDATE`.
- **Minimal remediation:** Enforced `NOT NULL` on `owner_bootstrapped_at` and `owner_user_id`, added `system_initialization_first_admin_pair_chk`, added `BEFORE INSERT OR UPDATE` trigger `system_initialization_state_invariants_trg` + `enforce_system_initialization_invariants()` (`SECURITY INVOKER`, owned by `core_owner`) rejecting any reset/modification of initialized fields (including `ON CONFLICT DO UPDATE` upserts) and verifying active `owner`/`admin` tiers on transition, updated `bootstrapOwner` to use direct write-once `INSERT`, and aligned Drizzle `.notNull()` metadata in `packages/db/src/schema/auth.ts`.

### RA-F02 — Sole Owner persistent-state protection
- **Disposition:** Confirmed database-boundary gap (service protections lacked full DB-level enforcement against `cms_runtime` mutations) — remediated and distinction documented.
- **Exact source references:** `infra/postgres/migrations/002-m01-auth-rbac.sql` (`enforce_grant_tier_invariants()`, `users_enforce_tier_invariants_trg`, `role_grants_enforce_tier_invariants_trg`, `cms_runtime` grants), `packages/auth/src/service.ts` (`proposeOrApplyAccountPolicyChange`, `approveAuthorizationChange`, `revokeUserSessions`).
- **Reproduction evidence:** On baseline `626ead2`, direct `cms_runtime` queries could suspend the sole Owner (`UPDATE users SET status = 'suspended'`), swap `users.home_grant_id` to another user's grant, revoke the active `owner` grant, or assign a `staff` grant to a fixed `admin` user; `cms_runtime` also held unnecessary `DELETE` grants on `users`, `role_grants`, `user_invitations`, and `authorization_changes`.
- **Database trust-boundary guarantees vs service/operational separation:**
  - **Application / CMS API (`@ibb/auth`):** Blocks non-Owner invitations, second-Owner grants/promotions, self-approval, cross-desk confirmation, and sole-Owner suspension/revocation/session-wipe with `403`/`409` + durable `denied` audit records.
  - **CMS Runtime DB identity (`cms_runtime`):** Trigger `role_grants_enforce_tier_invariants_trg` (`BEFORE INSERT OR UPDATE OR DELETE`) and `users_enforce_tier_invariants_trg` (`BEFORE INSERT OR UPDATE OR DELETE`) plus `REVOKE DELETE` on `users`, `role_grants`, `user_invitations`, `authorization_changes`, and `system_initialization_state` enforce at the PostgreSQL layer that sole Owner cannot be deleted, demoted, suspended/revoked, stripped of `switch_eligible`, left without a valid active owned `owner` `home_grant_id`, or lose their active `owner` grant; fixed `admin`/`staff` tiers cannot hold incompatible grants or transition tiers while incompatible active grants remain. Also cleared `homeGrantId: null` prior to tier-grant replacement inside `service.ts` so every transaction step satisfies DB invariants.
  - **Trusted migration/DBA identity (`core_owner`) & out-of-band recovery:** `core_owner` (non-login owner role reachable only by privileged migration operators, never `cms_runtime`) remains the sole boundary for controlled DDL upgrades and documented break-glass Owner recovery/ownership transfer ceremonies (`CLIENT_OPEN_ITEMS.md` `C04`).

### RA-F03 — Evidence, catalog metadata, and migration contract accuracy
- **Disposition:** Confirmed documentation & catalog inaccuracies — corrected and migration limitation transparently disclosed.
- **Catalog verification:** PostgreSQL `pg_proc` and `pg_trigger` inspection verified `private_core.enforce_grant_tier_invariants()` and `private_core.enforce_system_initialization_invariants()` run as `SECURITY INVOKER` (`prosecdef = false`, fixed `search_path=pg_catalog, private_core`, owned by `core_owner`, matching least privilege since `cms_runtime` already holds required read access without elevating trigger privileges), while `audit.record_auth_event` runs as `SECURITY DEFINER` (`prosecdef = true`, `search_path=pg_catalog, audit`, owned by `audit_owner`). Corrected trigger names (`users_enforce_tier_invariants_trg`, `role_grants_enforce_tier_invariants_trg`) and `pnpm test:m01` test breakdown counts across `M01_IMPLEMENTATION_REPORT.md` and `M01_SECURITY_REVIEW.md`.
- **SQL & Drizzle alignment:** Verified column-for-column parity across all 10 `private_core` tables and `audit.audit_events` between `002-m01-auth-rbac.sql` and `packages/db/src/schema/auth.ts` (partial unique indexes, CHECK constraints, and triggers remain authoritative in SQL DDL per M00/M01 design).
- **Migration boundary evidence & limitation:** Confirmed via `git ls-tree main -- infra/postgres/migrations/` (only `001-m00-privilege-probes.sql`), `git tag -l` (empty), and open Draft PR #9 that `002-m01-auth-rbac.sql` has never been merged or released. **Limitation disclosed:** Git metadata cannot independently prove an operator never manually applied a pre-RA draft of `002-m01-auth-rbac.sql` to an external database; therefore any pre-M02 deployment to a non-ephemeral environment must run an explicit pre-deployment freshness/schema gate rather than assuming idempotent downgrade-free in-place conversion from pre-RA 6-role DDL.
