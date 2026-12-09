# Database logical specification
PostgreSQL; UUID PK, timestamptz UTC, FK restrict by default, explicit cascade only ephemeral junctions. All mutable records have created_at, updated_at, version bigint; append-only snapshots/events created_at only. Types enums or constrained text; JSONB schemaVersion validated server-side. No executable content. Soft archive, retention/legal hold approved before deletion. Canonical projection schema public_read; private_core and ops logical domains. See DATABASE_PRIVILEGES.md for FND-05 contract. Auth adapter schema finalized after Better Auth spike.
| Entity | Key fields and constraints |
|---|---|
| users, sessions | user id, normalized unique email, status, three-tier `account_tier` (`owner`/`admin`/`staff`), `switch_eligible` (`owner` only; CHECK `account_tier = 'owner' OR switch_eligible = false`), partial unique index `users_single_owner_idx`, `home_grant_id`, `authz_epoch`; session id/user/`expires_at`/immutable `absolute_expires_at`/`active_grant_id`/`authz_epoch`; auth secrets adapter-private |
| role_grants | user, role (`owner`/`admin`/`staff`), scope, granted_by, revoked_at; unique active grant per (user, role, scope), partial unique `role_grants_single_active_owner_idx`, DB invariant preventing non-Owner from holding `owner` grant or `staff` holding `admin` grant; grant version |
| system_initialization_state | singleton out-of-band bootstrap tracker (`owner_bootstrapped_at`, `owner_user_id`, `first_admin_provisioned_at`, `first_admin_user_id`); enforces irreversible one-time Owner bootstrap and one-time first-Admin initial ceremony |
| user_invitations | invited email/name, SHA-256 `token_hash` (placeholder unredeemable until `approved` for Admin invitations), `account_tier` (`admin`/`staff` only), `switch_eligible = false`, canonical `proposal_hash`, `approval_status` (`pending`/`approved`/`rejected`), requester epoch, approver user/grant, expiry |
| authorization_changes | target_user, requester, approver, `proposed_tier` (`admin`/`staff` only), `proposed_switch_eligible`, `proposed_home_grant_id`, `proposed_status`, `proposed_grants`, `proposal_hash`, expected epoch/version, decision, reason, expiry; distinct Admin confirmation and immutable audit |
| editorial_profiles | optional unique user FK, public name/slug/bio, position, archived; preserve attribution |
| articles | unique slug, owner, working_revision_id, published_revision_id, publication_state, version; composite FK ensures revision belongs to article |
| article_revisions | article_id, revision_no unique per article, content JSONB, title, summary, SEO, type, risk, embargo_at, hash, creator; immutable after creation |
| revision_workflow | revision_id PK/FK, review_state, version, policy_version; mutable state separate from immutable snapshot |
| revision_contributors | revision_id/user_id unique; include material contributors across copied revisions |
| revision_authors | revision_id/profile_id/order; unique pairs and order |
| assignments | article, assignee, assigner, deadline, priority, state, brief |
| reviews, approvals | revision, actor, active grant, policy version, decision, hash, created/revoked; unique effective approval per required stage/actor |
| publication_schedules | article/revision, requested_by, requested_grant_id, approved_hash, policy_version, run_at, status, idempotency_key unique, lease; one active per article |
| publication_events | article, revision, action, actor, reason, time |
| categories, regions | parent_id FK, slug, state, name; region administrative code unique; validate cycles/depth under lock |
| tags, topics | normalized name unique, slug, state; aliases unique per namespace |
| revision_categories, revision_regions | revision/term PK, is_primary; partial unique primary per revision; exactly one primary category at submit/publish; max 3 secondary, regional primary required |
| revision_tags, revision_topics | revision/term unique; max 10 tags; topic P1 |
| redirects | namespace, old_path unique, internal target id, status; no cycles/open redirects |
| media_assets | owner, checksum, kind, state, license, attribution, retention, source; private original key |
| media_variants | asset, version, width, format, checksum, storage key unique, state; no overwrite |
| revision_media | revision/asset/variant refs; deletion restricted if referenced |
| layouts, layout_revisions | layout kind, active revision, version; immutable typed section/menu JSON |
| layout_approvals | revision, independent actor, hash, policy |
| breaking_notices | article, title, starts_at, expires_at, approval, status; expiry > start |
| advertisers, campaigns, creatives, ad_slots | owner, active_revision_id, start/end, priority; campaign/slot junction; immutable campaign revisions bind creative checksum, target, dates and slots; separate commercial and editorial approval records |
| company_profiles, policies, policy_revisions | typed content, immutable revision, effective_at, approval, public pointer |
| complaints, complaint_messages, evidence | restricted contact, case type/status/assignee, private keys; access audit |
| corrections, rights_of_reply | article/revision, approved public note, published_at |
| privacy_requests | restricted requester, verification, disposition, due date, legal hold |
| settings, setting_revisions, feature_flags | registered key, typed value, version, risk, approval; no secrets |
| emergency_unfreeze_approvals | scope, freeze_epoch, approver, reason, decision, created_at; exact epoch and independent actor |
| emergency_controls | scope, freeze_epoch, frozen, reason, actor, version; initialized before workflow, independent unfreeze approval |
| notifications, deliveries | recipient, event id, state; unique recipient/event/channel |
| audit_events | event id, actor, active role, action, target, outcome, trace id, redacted diff; independent export |
| outbox_events, jobs | event id unique, payload schema, state, attempts, next_at, lease token, idempotency key |
| public_read.articles, terms, profiles, layouts, policies, ads | sanitized projections only, revision id/hash, eligibility, published_at; no source identity/contact/draft |
P1 regional tables destination/event/business/report/update/encyclopedia with typed revisions and verification records; private reports separate. No P1 migrations in M00.
Indexes: public article slug unique, published_at DESC/id, category/region joins, GIN tsvector and trigram title; schedules(status,run_at), jobs(state,next_at), audit(target,time), assignments(assignee,state). Bound pagination; cursor time+id. Concurrency: SELECT FOR UPDATE for publish and hierarchy moves; optimistic version on edits; transactionally enforce counts/ownership and grant revocation. Migrations expand-contract, review SQL, test against disposable DB and staging restore, no destructive production migration without approval. Physical SQL, adapter tables and query plans delivered in milestones, not executed here.

P0 confidential data limited to case-scoped complaints, privacy requests and evidence; general source registry/identity notes deferred P1 subject policy. Never put source identity in article blocks, public author metadata, analytics or logs; use redacted editorial summaries. Case contact/evidence encrypted in transit/at rest, restricted by explicit assignment and purpose, access audited, retention/deletion/legal hold governed by approved policy before real data collection. M08 uses synthetic fixtures only until policy approved.
