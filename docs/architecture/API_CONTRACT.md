# API Contract v1 (M01-RA Three-Role Alignment)

Design baseline; M00 and M01 Auth/RBAC merged. M02 consumes the existing M01 authentication and session APIs. Future product APIs remain deferred to their owning milestones. CMS same-origin `/api/v1` routes and server actions share domain services. JSON, UUID, UTC ISO timestamps. Success `{data,meta:{requestId}}`; errors `{error:{code,message,fieldErrors?},meta:{requestId}}`. HTTP codes: `400` malformed, `401` unauthenticated, `403` denied, `404` hidden/missing, `409` stale version / state conflict, `422` domain validation, `429` rate limit, `503` unavailable. Mutations require CSRF/origin validation, authenticated actor, live active grant, object scope, and durable audit. `If-Match` optimistic version is required for mutable user/grant/policy/revision updates; `Idempotency-Key` is required for publish, schedule, activation, and upload finalize.

## 1. M01 Authentication, Session & Single-Owner Governance Endpoints

| Method and CMS path | Payload / response | Authorization & Invariants |
|---|---|---|
| `ALL /api/auth/[...all]` | Explicit 14-route Better Auth allowlist (all other 25 routes & unknown paths default-deny `404`) | Enforces `getStoredSessionStatus` (`active` status, mandatory TOTP, non-revoked, 30m idle, 12h immutable `absoluteExpiresAt`, `authzEpoch`), blocks `trustDevice` & MFA self-disable; requires 5m step-up on `/change-password` & `/two-factor/generate-backup-codes` |
| `GET /api/v1/me` | `{ actor, activeGrant, allowedGrants, switchEligible, authzEpoch }` | Live authenticated session (server-derived tier/eligibility; filtered own active grants) |
| `POST /api/v1/session/step-up` | `{ code \| backupCode } -> { mfaVerifiedAt, expiresAt }` | Authenticated user with TOTP enrolled; atomic 5-failure lockout (15m TTL); single-use CAS backup codes |
| `POST /api/v1/session/active-role` | `{ grantId } -> rotated session + clamped `Set-Cookie` | **Owner tier only** (`switchEligible = true`); live explicit grant belonging to Owner; fresh 5m MFA required on elevation or ambiguous scope change; revokes previous session |
| `POST /api/v1/users/invitations` | `{ email, name, accountTier, switchEligible:false, grants, homeGrantIndex?, expiresInHours? }` | **`users.invite` (Owner grant + fresh MFA only)**. Rejects `owner` tier/grant and `switchEligible:true`. `staff` invitations issue immediate activation token (`201`); `admin` invitations stay `pending` without usable token (`202`) until confirmed |
| `POST /api/v1/users/invitations/:invitationId/confirm` | `{ proposalHash, decision: 'approved' \| 'rejected', reason? }` | **`governance.confirm` (distinct eligible Admin grant + fresh MFA only)**. Not requester/subject; scope-checked (`org` or matching `desk:<slug>`); exact hash + unexpired + requester live `owner` revalidation; `approved` activates & returns token |
| `POST /api/v1/users/invitations/accept` | `{ token, password, name? } -> { userId, homeGrantId }` | Public invitation token redemption; checks `approvalStatus = 'approved'`, recomputes `proposalHash` integrity, enforces expiry & single-use `FOR UPDATE`, rejects `owner` tier/grants, forces `switchEligible = false` |
| `PUT /api/v1/users/:id/grants` | `{ grants, reason }`, `If-Match: <version>` -> `immediate (200)` or `pending_approval (202)` | **`roles.manage` (Owner grant + fresh MFA only)**. Sole Owner self/target modification denied (`403`). Strict reductions immediate with epoch bump & session revocation; grant/scope additions `pending_approval` |
| `POST /api/v1/users/:id/account-policy-changes` | `{ accountTier, switchEligible, homeGrantId, status?, reason }`, `If-Match: <version>` -> `200` or `202` | **`roles.manage` (Owner grant + fresh MFA only)**. Sole Owner target/self denied; `owner` tier & `switchEligible:true` on non-Owner denied. Demotion (`admin->staff`) & `suspended`/`revoked` status immediate; `staff->admin` promotion & `suspended->active` reactivation `pending_approval` |
| `POST /api/v1/users/:id/sessions/revoke` | `{ reason }`, `If-Match: <version>` -> `{ userId, revokedCount, authzEpoch }` | **`roles.manage` (Owner grant + fresh MFA only)** for Admin/Staff targets; revokes active sessions and bumps `authzEpoch`; sole Owner self-action denied |
| `POST /api/v1/users/:id/authorization-changes/:changeId/approve` | `{ proposalHash, decision: 'approved' \| 'rejected', reason? }` | **`governance.confirm` (distinct eligible Admin grant + fresh MFA only)**. Not requester (even after role switch), not target; validates target + tier + scope + version + epoch + hash + requester authority before BOTH `approved` and `rejected` |
| `GET /api/v1/audit` | `?limit=&cursor= -> scoped redacted audit events` | `audit.read`: `owner` org-wide; `org` `admin` editorial + own; `desk` `admin` matching `scopeKey` + own; `staff` own only |

Out-of-band operational procedures (`bootstrapOwner`, `provisionFirstAdmin`, Owner recovery/transfer) are **never** exposed over CMS HTTP APIs.

## 2. Planned Product APIs (M02–M14, Deferred Scope)

| Method and CMS path | Payload / response | Authorization (Three-Role M01-RA) |
|---|---|---|
| `POST /articles` | `title, type -> id, revision, version` | `article.create` (`Admin` or `Staff`) |
| `GET /articles`, `GET /articles/:id` | scoped list / article DTO | `article.read` (`Owner` metadata oversight; `Admin` editorial scope; `Staff` own/assigned) |
| `POST /articles/:id/revisions` | `baseRevisionId, blocks, metadata, taxonomy -> revisionId` | `article.edit` (`Admin` editorial scope; `Staff` own/assigned) |
| `POST /articles/:id/assignments` | `assignee, brief, deadline -> assignment` | `article.assign` (`Admin`) |
| `POST /articles/:id/reviews` | `revisionId, action, notes -> review` | `article.submit` (`Admin`/`Staff`) or `article.review` (`Admin`) |
| `POST /articles/:id/approvals` | `revisionId, hash, stage -> approval` | `article.approve.standard` / `article.approve.high` (`Admin`, distinct independent actor) |
| `POST /articles/:id/publications` | `revisionId, mode, runAt?, reason -> event/schedule` | `article.publish` / `article.publish` AND `article.schedule` (`Admin`) |
| `DELETE /articles/:id/schedules/:scheduleId` | `reason -> canceled` | `article.schedule` (`Admin`) |
| `POST /articles/:id/corrections` | `revisionId, note -> correction draft` | `correction.manage` (`Admin` or `Staff` own/assigned draft) |
| `POST /articles/:id/withdrawals` | `reason, type -> event` | `article.withdraw` (`Admin`) |
| `POST /media/uploads`, `POST /media/uploads/:id/finalize`, `PATCH /media/:id` | upload intent / finalize / metadata | `media.upload` / `media.edit` (`Admin`; `Staff` own/assigned) |
| `GET /media`, `POST /media/:id/archive` | scoped list / archive | `media.read` (`Owner` read; `Admin`; `Staff` own/assigned); `media.archive` (`Admin`) |
| `GET/POST/PATCH /taxonomy/:kind*` | terms, suggestions, merge proposals, merge, publish | `taxonomy.read` (all); `taxonomy.suggest` (`Admin`/`Staff`); `create/edit/merge/publish` (`Admin`) |
| `GET/POST /layouts/:kind*`, `POST /breaking` | layout revisions, approvals, publish, breaking | `layout.read` (`Owner` read; `Admin`); `edit/approve/publish/breaking` (`Admin`) |
| `POST /campaigns*` (M10) | commercial campaign draft, approvals, activate | Explicit commercial module assignment (`ads.edit`/`ads.activate` conditional `Admin`/`Staff`); `ads.approve` (`Owner` commercial + `Admin` editorial safety) |
| `POST /policies/:id/*` (M08) | corporate / editorial legal policies | Corporate scope (`Owner`) or editorial scope (`Admin`); `legal.read` `Staff` assigned |
| `GET/POST /complaints*`, `POST /privacy-requests*` (M08) | private cases & actions | Case-assigned only (`complaints.read/manage` all roles strictly by assignment; `privacy.manage` designated `Owner`/`Admin`) |
| `PATCH /settings/:key`, `POST /settings/:key/approve` (M11) | typed setting & approval | Governance scope (`Owner`) or editorial scope (`Admin`) |
| `POST /system/freeze`, `/system/unfreeze*`, `GET /health/summary` | freeze, unfreeze, redacted health | `system.freeze` (`Owner`/`Admin`); unfreeze distinct `Owner` + `Admin`; `system.health` (`Owner`/`Admin`) |

Public endpoints (`GET /api/v1/search`, `POST /api/v1/complaints`, `POST /api/v1/metrics`) remain portal-scoped, anonymized/redacted, and strictly separated from `private_core` and CMS credentials.
