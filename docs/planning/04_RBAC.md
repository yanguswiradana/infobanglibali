# RBAC and active role switching
> **Historical draft note (SUPERSEDED):** Superseded by [RBAC_MATRIX.md](../architecture/RBAC_MATRIX.md) and [DECISION_LOG.md](../decisions/DECISION_LOG.md) D024 (strictly three production roles: `owner`, `admin`, `staff`; single-Owner invariant; Owner-only switching; fixed `admin` and `staff`; single-Owner + distinct Admin governance). Legacy six-role table retained below as historical planning context only.

Decision: hierarchical scoped RBAC, default deny. One account per person, no shared credentials. Roles Owner/Super Admin, Administrator, Chief Editor, Editor, Reporter, Marketing. Owner can activate explicitly authorized application roles; Administrator and Chief Editor can switch only to assigned permitted roles; Editor, Reporter, Marketing fixed by default. Active permissions are not union of all roles. No implicit hierarchy grants; no infrastructure secrets even to Owner.
Baseline permission matrix (R read, W scoped draft/edit, A approve, P publish, M manage; all subject to object scope and independent actor restrictions):
| Domain | Owner | Admin | Chief | Editor | Reporter | Marketing |
|---|---|---|---|---|---|---|
| Editorial | R | R limited | RWAP | RWA/P standard | RW own/assigned | commercial briefs only |
| Media | R | M technical | M editorial | RW | RW own/assigned | RW campaigns |
| Taxonomy/homepage | R | M technical | M/approve/publish | W assigned | suggest | none |
| Ads | R | technical config | editorial review | review | none | RW campaigns |
| Users/roles | M | delegated lower roles | none | none | none | none |
| Security/health | scoped R/emergency | scoped R/emergency | editorial alerts | own alerts | own alerts | own alerts |
| Legal policies | authorized approval | W if delegated | editorial approval | W assigned | none | none |
Owner performs editorial operations only by activating authorized editorial role. No self-grant, no modification of equal/higher privilege by delegated admin. High-risk changes independent approval; emergency freeze immediate authorized, restore separately approved. Source identities and complaint data restricted by purpose.
Better Auth candidate: invitation-only, MFA mandatory, passkey preferred, recovery codes, secure HttpOnly cookies, session rotation and revocation. Step-up on elevation, sensitive operations; server validates actor, active role, grant version, object scope on every route/action/job. Role switching persists server-side, invalidates stale authorization, handles multiple tabs; original actor ID immutable in audit. Prevent self-approval using revision contributors, not active role. Audit grants, revocations, switches, failed authorization. Break-glass infra path separate, logged and tested.
Acceptance: cross-role/IDOR denial, stale session denied after grant revocation, no escalation by request tampering, no self-approval through switch, fixed roles cannot switch. Exact role grants and staffing pending.