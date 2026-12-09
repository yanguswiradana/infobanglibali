# RBAC Matrix — Three-Role Single-Owner Production Contract (M01-RA)

> **Active normative contract (D024 / M01-RA):** Supersedes the prior six-role (`owner`/`admin`/`chief`/`editor`/`reporter`/`marketing`) and dual-Owner drafts.

Production defines **exactly three application roles and account tiers**: `owner`, `admin`, `staff`. No legacy role aliases, implicit role grants, or permission unions exist. Every CMS operation is default-deny and evaluated against **exactly one live active grant**, active account status, mandatory TOTP MFA, current `authz_epoch`, 30-minute idle / 12-hour immutable absolute session bounds, and object scope.

## 1. Account Tiers and Switching Policy

| Account Tier | Permitted Explicit Grants | Role Switching | Notes |
|---|---|---|---|
| `owner` | `owner`, `admin`, `staff` | **Yes (Owner-only)** | Single Owner account globally; may hold multiple explicitly assigned grants and switch using fresh 5m MFA on elevation/return without logging out. Operating as `admin` or `staff` removes all active `owner` permissions. |
| `admin` | `admin` | **No (Fixed)** | Multiple Admins allowed (`org` or `desk:<slug>` scope); cannot become switch-eligible, hold `owner` grants, or grant/escalate accounts independently. |
| `staff` | `staff` | **No (Fixed)** | Multiple Staff allowed (`own`, `assigned`, `desk:<slug>`, or future `commercial` case scope); fixed to `staff`. |

## 2. Normative Permission Matrix

Legend: **YES** = permitted subject to object scope and operation guards; **NO** = denied; **OWN** = own resources only; **ASSIGNED** = explicitly assigned resources only; **READ** = read-only; **CONDITIONAL** = requires explicit additional operation-specific authorization, assignment, hash/version binding, and live transactional checks. Unlisted permissions are denied.

| Permission | Owner | Admin | Staff |
|---|---|---|---|
| `users.invite` | YES, governance policy | NO | NO |
| `roles.manage` | YES, governance policy | NO | NO |
| `governance.confirm` | NO | CONDITIONAL (confirm/reject Owner-initiated increases within scope & tier ceiling) | NO |
| `article.read` | READ, oversight metadata | YES, authorized editorial scope | OWN / ASSIGNED |
| `article.create` | NO | YES | YES |
| `article.edit` | NO | YES | OWN / ASSIGNED |
| `article.submit` | NO | YES | OWN / ASSIGNED |
| `article.assign` | NO | YES | NO |
| `article.review` | NO | YES | NO |
| `article.approve.standard` | NO | CONDITIONAL | NO |
| `article.approve.high` | NO | CONDITIONAL | NO |
| `article.publish` | NO | CONDITIONAL | NO |
| `article.schedule` | NO | CONDITIONAL | NO |
| `article.withdraw` | NO | CONDITIONAL | NO |
| `correction.manage` | NO | YES | OWN / ASSIGNED draft only |
| `media.read` | READ | YES | OWN / ASSIGNED |
| `media.upload` | NO | YES | OWN / ASSIGNED |
| `media.edit` | NO | YES | OWN / ASSIGNED |
| `media.archive` | NO | CONDITIONAL | NO |
| `taxonomy.read` | YES | YES | YES |
| `taxonomy.suggest` | NO | YES | YES |
| `taxonomy.create` | NO | YES | NO |
| `taxonomy.edit` | NO | YES | NO |
| `taxonomy.merge.propose` | NO | YES | NO |
| `taxonomy.merge` | NO | CONDITIONAL | NO |
| `taxonomy.publish` | NO | CONDITIONAL | NO |
| `layout.read` | READ | YES | NO |
| `layout.edit` | NO | YES | NO |
| `layout.approve` | NO | CONDITIONAL | NO |
| `layout.publish` | NO | CONDITIONAL | NO |
| `breaking.manage` | NO | CONDITIONAL | NO |
| `ads.edit` | NO by default | CONDITIONAL (explicit commercial assignment) | CONDITIONAL (explicit commercial assignment) |
| `ads.approve` | CONDITIONAL commercial approval | CONDITIONAL editorial safety | NO |
| `ads.activate` | NO by default | CONDITIONAL (explicit commercial assignment) | CONDITIONAL (explicit commercial assignment) |
| `legal.read` | Authorized corporate scope | Authorized editorial scope | ASSIGNED |
| `legal.edit` | Authorized corporate scope | Authorized editorial scope | NO |
| `legal.approve` | CONDITIONAL corporate scope | CONDITIONAL editorial scope | NO |
| `legal.publish` | CONDITIONAL corporate scope | CONDITIONAL editorial scope | NO |
| `company.manage` | YES | NO | NO |
| `editorial_profiles.manage` | READ oversight | YES | NO |
| `complaints.read` | ASSIGNED | ASSIGNED | ASSIGNED |
| `complaints.manage` | ASSIGNED | ASSIGNED | ASSIGNED draft only |
| `privacy.manage` | CONDITIONAL, designated | CONDITIONAL, designated | NO |
| `settings.manage` | Authorized governance scope | Editorial scope only | NO |
| `settings.approve` | CONDITIONAL governance scope | CONDITIONAL editorial scope | NO |
| `system.health` | YES, redacted | Scoped, redacted | NO |
| `audit.read` | Organization-wide | Editorial / explicitly scoped | OWN |
| `system.freeze` | YES | YES, authorized scope | NO |
| `system.unfreeze` | CONDITIONAL | CONDITIONAL | NO |
| `system.unfreeze.approve` | CONDITIONAL | CONDITIONAL | NO |
| `notifications.read` | OWN | OWN | OWN |
| `preferences.manage` | OWN | OWN | OWN |

## 3. Single-Owner Lifecycle & Sensitive Governance

1. **Single-Owner Invariant:** At most one account holds `account_tier = 'owner'` and one active `owner` grant globally, enforced by domain policy, strict validation, transactional advisory locking, and PostgreSQL partial unique indexes (`users_single_owner_idx`, `role_grants_single_active_owner_idx`) plus grant-tier database invariants. Normal CMS APIs never invite, create, promote to, demote, suspend, or revoke an `owner`.
2. **Initial Provisioning:**
   - **Initial Owner Bootstrap:** One-time out-of-band offline ceremony (`bootstrapOwner`), unavailable over public HTTP, locked via `pg_advisory_xact_lock` and durable `private_core.system_initialization_state`.
   - **First Admin Provisioning:** One-time out-of-band offline ceremony (`provisionFirstAdmin`) after Owner initialization, unavailable over HTTP, recorded durably in `system_initialization_state.first_admin_provisioned_at`. Once initialized, this mechanism permanently refuses reuse even if Admin accounts are later suspended, revoked, or unavailable.
3. **Ordinary Governance & Independent Confirmation:**
   - **Direct Owner + Fresh MFA (<= 5m):** Invite fixed `staff`; reduce `admin` or `staff` grants; demote `admin` to `staff`; suspend `admin` or `staff`; revoke `admin` or `staff` sessions.
   - **Owner Proposal + Distinct Eligible Admin Confirmation (`governance.confirm`, fresh MFA on both actors):** Invite additional `admin` (unapproved Admin invitations never yield usable activation tokens); promote `staff` to `admin`; expand `admin` or security-sensitive `staff` grants/scope; reactivate a suspended account.
   - **Contributor & Actor Independence:** Checked against immutable `actor_user_id`, not active grant. An `owner` who creates a proposal (even if later switching to `admin`) or any target subject cannot approve or reject that proposal. Desk-scoped Admins cannot confirm or reject org-level or cross-desk proposals.
4. **Deferred Operational Procedures (Release Gate):** Recovery of the sole Owner account, ownership transfer (single transaction revoking previous Owner and activating replacement Owner), credential/MFA reset for Admin/Staff, and recovery when zero active Admins remain require separately authorized out-of-band operational custody and physical identity verification (`CLIENT_OPEN_ITEMS.md` C03/C04/C10). No hidden CMS bypass exists.
5. **Future Scoped Modules (Not Exposed in M01):** Commercial (`ads.*`), legal (`legal.*`), privacy (`privacy.manage`), complaint handling (`complaints.*`), and confidential-source access require explicit module-specific case/campaign assignments when their owning milestones (`M08`, `M10`, `P1`) are implemented; holding an `org` or `desk` grant does not grant default access to unassigned cases or inactive commercial modules.
