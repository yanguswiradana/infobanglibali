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
