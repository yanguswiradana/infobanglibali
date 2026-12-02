# RBAC matrix
O Owner, A Admin, C Chief, E Editor, R Reporter, M Marketing. Default deny; one active grant, never union. O may switch to assigned roles; A/C explicitly authorized lower roles; E/R/M fixed. Scope org/desk/own-assigned/commercial; private source access separately case-assigned.
| Permission | O | A | C | E | R | M |
|---|---|---|---|---|---|---|
| role.switch | yes | scoped | scoped | - | - | - |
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
| ads.approve | org | - | editorial review | - | - | - |
| ads.activate | - | - | - | - | - | approved campaign |
| legal.edit | - | delegated | org | assigned | - | - |
| legal.approve/publish | corporate | - | editorial | - | - | - |
| complaints.read/manage | assigned | technical case | assigned | assigned | - | commercial case |
| privacy.manage | designated | designated | - | - | - | - |
| settings.manage | org | delegated | editorial | - | - | - |
| settings.approve | org | - | editorial | - | - | - |
| system.health/audit.read | scoped | scoped | editorial | own | own | own |
| system.freeze | yes | delegated | editorial | - | - | - |
| system.unfreeze | approved | delegated approved | editorial approved | - | - | - |
All staff own preferences/notifications. Every action verifies session, grant, authz epoch and object scope; transaction rechecks critical authorization. Revoke increments epoch, invalidates sessions and eligibility of pending schedules/approvals. Switch rotates session, stale tabs conflict, elevation fresh MFA (proposed 5 min). Idle 30 min/absolute 12h proposed. No self-grant or equal/higher grant management by A. No contributor approves own revision even after role switch; high-risk reviewer and chief distinct. Independent sensitive approval; freeze immediate, unfreeze independent approval. O must switch for editorial actions; no secrets or infrastructure access from CMS. Bootstrap owner out-of-band audited, recovery separate. Test generated matrix positive/negative for each role, object scope, stale grant, actor and multiple tabs. Client staffing pending; insufficient independent reviewers means hold publication.