# RBAC matrix
O Owner, A Admin, C Chief, E Editor, R Reporter, M Marketing. Default deny; one active grant, never union. O may switch to assigned roles (all application roles may be explicitly assigned, never implicit); A/C explicitly authorized lower roles; E/R/M fixed. Scope org/desk/own-assigned/commercial; private source access separately case-assigned.
| Permission | O | A | C | E | R | M |
|---|---|---|---|---|---|---|
| role.switch (account capability, not active-role permission) | eligible | eligible | eligible | fixed account: no | fixed account: no | fixed account: no |
| users.invite, roles.manage | org | lower only | - | - | - | - |
| article.read | oversight | metadata | org | desk | own | commercial |
| article.create/edit/submit | - | - | org | desk | own | - |
| article.assign/review | - | - | org | desk | - | - |
| article.approve.standard | - | - | org | desk | - | - |
| article.approve.high | - | - | org | - | - | - |
| article.publish/schedule | - | - | org | standard desk | - | - |
| article.withdraw | - | - | org | - | - | - |
| correction.manage | - | - | org | draft desk | - | - |
| media.read/upload/edit | read | technical | org | desk | own | campaign |
| media.archive | - | technical | org | - | - | - |
| taxonomy.read/suggest | yes | yes | yes | yes | yes | - |
| taxonomy.create/edit | - | technical | org | assigned | - | - |
| taxonomy.merge/publish | - | propose | org | - | - | - |
| layout.read | yes | yes | yes | yes | - | - |
| layout.edit | - | technical | org | assigned | - | - |
| layout.approve/publish, breaking.manage | - | - | org | - | - | - |
| ads.edit | - | technical | - | - | - | campaign |
| ads.approve | commercial approval | - | editorial safety approval | - | - | - |
| ads.activate | - | - | - | - | - | approved campaign |
| legal.read | corporate | delegated | editorial | assigned | - | - |
| company.manage | corporate | propose | propose editorial identity | - | - | - |
| editorial_profiles.manage | oversight | delegated | editorial | - | - | - |
| system.unfreeze.approve | independent | - | independent editorial scope | - | - | - |
| notifications.read/preferences.manage | own | own | own | own | own | own |
| legal.edit | - | delegated | org | assigned | - | - |
| legal.approve/publish | corporate | - | editorial | - | - | - |
| complaints.read/manage | assigned | technical case | assigned | assigned | - | commercial case |
| privacy.manage | designated | designated | - | - | - | - |
| settings.manage | org | delegated | editorial | - | - | - |
| settings.approve | org | - | editorial | - | - | - |
| system.health/audit.read | scoped | scoped | editorial | own | own | own |
| system.freeze | yes | delegated | editorial | - | - | - |
| system.unfreeze | approved | delegated approved | editorial approved | - | - | - |
Grouped permissions are separate keys with explicit per-action restrictions: media.read is the only Owner media permission; technical Admin taxonomy.merge means propose only (use taxonomy.merge.propose), not execute; Admin settings grants exclude security baseline. Editor correction.manage permits draft only. Marketing ads.activate requires exact campaign revision with separate independent commercial and editorial safety approvals; neither approver may be a contributor to that revision, and approvals must come from distinct people. Marketing cannot edit news; sponsored brief is a commercial request only. No generic management permission implies approval. Unfreeze requires independent system.unfreeze.approve bound to freeze epoch and scope. All staff own preferences/notifications. Every action verifies session, grant, authz epoch and object scope; transaction rechecks critical authorization. Revoke increments epoch, invalidates sessions and eligibility of pending schedules/approvals. Switch rotates session, stale tabs conflict, elevation fresh MFA (proposed 5 min). Idle 30 min/absolute 12h proposed. No self-grant or equal/higher grant management by A. No contributor approves own revision even after role switch; high-risk reviewer and chief distinct. Independent sensitive approval; freeze immediate, unfreeze independent approval. O must switch for editorial actions; no secrets or infrastructure access from CMS. Bootstrap owner out-of-band audited, recovery separate. Test generated matrix positive/negative for each role, object scope, stale grant, actor and multiple tabs. Client staffing pending; insufficient independent reviewers means hold publication.
Role switching is the sole account-level authorization exception: a switch-eligible higher account retains the ability to return from a lower active grant to another explicitly assigned grant after required step-up. A fixed-role account cannot acquire this capability from request data. All domain operations still use only the active grant. Persist switch eligibility separately from active role; test return from Reporter to Owner and denial for a fixed Reporter account. Taxonomy creation and suggestion are distinct permissions: suggestion never creates an active term. Freeze may be executed immediately by one authorized actor; independent approval applies to unfreeze, not initial containment.

## Account-tier and switch lifecycle (M01 contract)
Tier is a server-owned account classification, not an active role. Explicit target grant must be live, belong to actor, fit account tier and authorized scope; no implicit grants. Owner tier may hold any application role; Administrator tier Admin/Editor/Reporter/Marketing; Chief tier Chief/Editor/Reporter; Editor, Reporter and Marketing tiers only their own role, no switching. Admin cannot activate Chief or Owner. Multiple grants are permitted only within approved scope; switching never expands a grant's object scope. Default/home grant designated on account creation. A/C cannot administer switch eligibility, account tier or home grant.
Only an Owner operating in active Owner grant can propose tier/eligibility/home-grant changes for another account. A distinct authorized Owner approves any increase in authority after fresh MFA, exact proposal hash/version and target validation; no self-grant, no subject as approver. First Owner bootstrap out-of-band audited; if independent Owner unavailable, elevation waits for separately authorized recovery procedure, never hidden bypass. Revocation/reduction immediate by authorized Owner, independently audited; no self-escalation through revocation. Admin grant management limited to explicitly delegated scopes and allowed lower roles for fixed or eligible target accounts, no changes to tier/eligibility, no assigning equal/higher role or own grants. Changes to grants that increase authority require independent authorized approval; enforce active grant and scope on both actors.
Transaction locks account and affected grants, validates version, updates tier/eligibility/home grant and grant set, increments authz_epoch, invalidates all target sessions and pending change proposals, revokes ineligible grants and marks affected pending approvals/schedules for revalidation. Revocation of switch eligibility alone does not retroactively revoke otherwise valid historical publications; pending approvals/jobs must revalidate recorded grant and current policy, deny if invalid. Re-login uses valid designated home grant; if none, suspend access pending administrative correction. Audit requester/approver/target, prior/new tier/eligibility, grant IDs/scopes, reason, outcome, epoch and request ID, without secret values. Switch endpoint checks account eligibility + target grant + epoch; fresh MFA on elevation or ambiguous privilege change, rotate session and deny stale tabs. Test every allowed/denied tier target, return from lower role, forged scope, self-grant, approval replay, revocation during switch and concurrent schedule.
