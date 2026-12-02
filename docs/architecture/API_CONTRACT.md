# API contract v1
Design baseline; M00 foundation authorized separately; product APIs deferred to owning milestones. CMS same-origin /api/v1 routes and server actions share domain services. JSON, UUID, UTC ISO timestamps. Success {data,meta:{requestId}}; errors {error:{code,message,fieldErrors?},meta:{requestId}}. 400 malformed, 401 unauthenticated, 403 denied, 404 hidden/missing, 409 stale version, 422 domain validation, 429 rate limit, 503 unavailable. Mutations require CSRF/origin validation, authenticated actor, active grant, object scope and audit. If-Match version required for mutable updates; Idempotency-Key required for publish, schedule, activation and upload finalize; replay same body only.
| Method and CMS path | Payload / response | Authorization |
|---|---|---|
| GET /me | actor, active grant, allowed grants, epoch | authenticated |
| POST /session/active-role | grantId, fresh step-up proof -> rotated session | account-level role.switch eligibility, target grant validation and step-up |
| POST /users/invitations | email, grants -> invitation | users.invite |
| PUT /users/:id/grants | proposed grants, version, reason -> change proposal or immediate reduction | roles.manage, delegated scope; independent approval for increase |
| POST /users/:id/account-policy-changes | tier, switchEligible, homeGrantId, version, reason -> proposal or immediate reduction | active Owner only, fresh MFA, other account |
| POST /users/:id/authorization-changes/:changeId/approve | proposalHash, version, step-up proof -> committed change and epoch | independent authorized approver; Owner only for account policy; not requester/subject |
| POST /articles | title,type -> id,revision,version | article.create |
| GET /articles | cursor,desk,state,q -> scoped list | article.read |
| GET /articles/:id | scoped article DTO | article.read |
| POST /articles/:id/revisions | baseRevisionId,blocks,metadata,taxonomy -> revisionId | article.edit |
| POST /articles/:id/assignments | assignee,brief,deadline -> assignment | article.assign |
| POST /articles/:id/reviews | revisionId,action,notes -> review | article.submit for submit; article.review for review decisions |
| POST /articles/:id/approvals | revisionId,hash,stage -> approval | article.approve.standard or article.approve.high according to required stage |
| POST /articles/:id/publications | revisionId,mode,runAt?,reason -> event/schedule | article.publish for immediate; article.publish AND article.schedule for scheduled |
| DELETE /articles/:id/schedules/:scheduleId | reason -> canceled | article.schedule |
| POST /articles/:id/corrections | revisionId,note -> correction draft | correction.manage |
| POST /articles/:id/withdrawals | reason,type -> event | article.withdraw |
| POST /media/uploads | type,size,checksum -> uploadId,url,expiry | media.upload |
| POST /media/uploads/:id/finalize | checksum -> quarantined job | media.upload |
| GET /media | cursor,filters -> scoped list | media.read |
| PATCH /media/:id | typed metadata -> version | media.edit |
| POST /media/:id/archive | reason -> state | media.archive |
| GET /taxonomy/:kind | cursor,q -> terms | taxonomy.read |
| POST /taxonomy/:kind | typed term -> draft | taxonomy.create |
| POST /taxonomy/:kind/suggestions | proposed term -> private suggestion | taxonomy.suggest |
| PATCH /taxonomy/:kind/:id | patch -> version | taxonomy.edit |
| POST /taxonomy/:kind/:id/merge-proposals | targetId,impactVersion -> proposal | taxonomy.merge.propose |
| POST /taxonomy/:kind/:id/merge | targetId,impactVersion -> job | taxonomy.merge |
| POST /taxonomy/:kind/:id/publish | revisionId -> event | taxonomy.publish |
| GET /layouts/:kind | draft/current -> DTO | layout.read |
| POST /layouts/:kind/revisions | baseId,sections -> revision | layout.edit |
| POST /layouts/:kind/approvals | revisionId -> approval | layout.approve |
| POST /layouts/:kind/publish | revisionId,approvalId -> event | layout.publish |
| POST /breaking | articleId,title,startsAt,expiresAt -> notice | breaking.manage |
| POST /campaigns | advertiser,dates,slots,creative -> draft | ads.edit |
| POST /campaigns/:id/approve | revisionId,stage,hash -> approval | ads.approve scoped to commercial or editorial safety |
| POST /campaigns/:id/activate | revisionId,commercialApprovalId,editorialApprovalId -> status | ads.activate |
| POST /policies/:id/revisions | blocks,effectiveAt -> revision | legal.edit |
| POST /policies/:id/approve | revisionId -> approval | legal.approve |
| POST /policies/:id/publish | revisionId,approvalId -> event | legal.publish |
| GET /complaints | cursor,status -> restricted list | complaints.read |
| POST /complaints/:id/actions | action,notes -> state | complaints.manage |
| POST /privacy-requests/:id/actions | action,reason -> state | privacy.manage |
| PATCH /settings/:key | typed value -> proposed/active revision | settings.manage |
| POST /settings/:key/approve | revisionId -> approved revision | settings.approve |
| POST /system/freeze | scope,reason -> event | system.freeze |
| POST /system/unfreeze-approvals | scope,freezeEpoch,reason -> approval | system.unfreeze.approve; distinct actor |
| POST /system/unfreeze | approvedChangeId -> event | system.unfreeze |
| GET /health/summary | redacted status | system.health |
| GET /audit | cursor,filters -> scoped redacted list | audit.read |
Public search GET /api/v1/search?q=&category=&region=&cursor= returns published summaries and safe highlight spans, not HTML. q max 120 chars, limit default 20 max 50. Public complaint POST /api/v1/complaints typed contact/case/anti-bot -> opaque receipt; no enumeration. Metrics POST /api/v1/metrics bounded event -> 202 via separate ingest identity, no arbitrary URLs or PII. Public pages use read-only DAL. All IDs checked for aggregate ownership; no mass assignment. Exact Zod/OpenAPI schemas and route tests delivered in owning milestone. Negative tests: wrong scope, stale version, revoked grant, duplicate request, forged role, invalid links/blocks and CSRF.
All endpoint permission alternatives are action-specific, never a fallback OR for escalation. Approval and activation validate exact immutable snapshot, scope and independent actor. Public media authorization is separate from private upload URL; private files never exposed by processing completion. Staff preference/notification, identity/profile and remaining operational endpoints must be specified in owning milestone before implementation; this contract is not exhaustive OpenAPI.

GET /me exposes server-derived tier, switch eligibility, active grant and filtered allowed target grants to the authenticated actor only. Invitations default to fixed account unless approved account policy permits switching; bootstrap Owner is separately audited. Account-policy changes never accepted via generic grant or profile update. Reduction revokes invalid grants/sessions and revalidates pending approvals/jobs. See RBAC_MATRIX for tier and independent approval rules.
