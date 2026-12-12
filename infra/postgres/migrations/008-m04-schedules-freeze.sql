-- M04 Lane C: durable publication schedules + minimal freeze/epoch controls.
-- Additive only; never rewrites 001-005. Forward-only.
SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.publication_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  sealed_digest text NOT NULL CHECK (length(sealed_digest) > 0),
  requester_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  grant_id uuid NOT NULL REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  policy_version text NOT NULL CHECK (length(policy_version) > 0),
  run_at timestamptz NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  state text NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'cancelled', 'executed', 'blocked', 'failed')),
  lease_owner text,
  lease_expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_schedules_idempotency_key_unique UNIQUE (idempotency_key),
  CONSTRAINT publication_schedules_lease_pair_chk
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

-- At most one active schedule per article. Cancelled/executed/blocked/failed
-- rows remain as durable history and never satisfy the partial predicate.
CREATE UNIQUE INDEX IF NOT EXISTS publication_schedules_one_active_per_article_idx
  ON private_core.publication_schedules (article_id)
  WHERE state = 'active';

CREATE INDEX IF NOT EXISTS publication_schedules_due_idx
  ON private_core.publication_schedules (run_at, id)
  WHERE state = 'active';

CREATE INDEX IF NOT EXISTS publication_schedules_article_idx
  ON private_core.publication_schedules (article_id, created_at DESC);

-- A schedule binds one revision of the same article. The binding columns are
-- immutable after insert; only lifecycle/lease columns may change.
CREATE OR REPLACE FUNCTION private_core.enforce_publication_schedule_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private_core.article_revisions r
      WHERE r.id = NEW.revision_id
        AND r.article_id = NEW.article_id
    ) THEN
      RAISE EXCEPTION 'Schedule revision must belong to the scheduled article'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.article_id IS DISTINCT FROM OLD.article_id
       OR NEW.revision_id IS DISTINCT FROM OLD.revision_id
       OR NEW.sealed_digest IS DISTINCT FROM OLD.sealed_digest
       OR NEW.requester_user_id IS DISTINCT FROM OLD.requester_user_id
       OR NEW.grant_id IS DISTINCT FROM OLD.grant_id
       OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
       OR NEW.run_at IS DISTINCT FROM OLD.run_at
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Publication schedule binding is immutable'
        USING ERRCODE = '23514';
    END IF;
    -- updated_at is trigger-maintained so worker_publisher never needs UPDATE
    -- on that column (contract lease grant is exactly five columns).
    NEW.updated_at := now();
    IF NEW.version < OLD.version THEN
      RAISE EXCEPTION 'Publication schedule version cannot move backwards'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_publication_schedule_invariants() FROM PUBLIC;

DROP TRIGGER IF EXISTS publication_schedules_invariants_trg
  ON private_core.publication_schedules;
CREATE TRIGGER publication_schedules_invariants_trg
  BEFORE INSERT OR UPDATE ON private_core.publication_schedules
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_publication_schedule_invariants();

CREATE TABLE IF NOT EXISTS private_core.emergency_controls (
  scope_key text PRIMARY KEY
    CHECK (scope_key = 'org' OR scope_key ~ '^desk:[a-z0-9-]+$'),
  frozen boolean NOT NULL DEFAULT true,
  freeze_epoch bigint NOT NULL DEFAULT 0 CHECK (freeze_epoch >= 0),
  frozen_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  frozen_at timestamptz,
  reason text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT emergency_controls_frozen_metadata_chk
    CHECK (frozen = false OR (frozen_by_user_id IS NOT NULL AND frozen_at IS NOT NULL))
);

-- Seed the root scope explicitly unfrozen. A missing row is treated as frozen
-- by workflow-freeze.isFrozen (fail-closed), so this is the only default-open
-- control and it is created by the migration, not by runtime seed code.
INSERT INTO private_core.emergency_controls
  (scope_key, frozen, freeze_epoch, frozen_by_user_id, frozen_at, reason)
VALUES
  ('org', false, 0, NULL, NULL, 'initialized')
ON CONFLICT (scope_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS private_core.emergency_unfreeze_approvals (
  scope_key text NOT NULL,
  freeze_epoch bigint NOT NULL CHECK (freeze_epoch >= 1),
  approver_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  approver_role text NOT NULL CHECK (approver_role IN ('owner', 'admin')),
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, freeze_epoch, approver_user_id)
);

CREATE INDEX IF NOT EXISTS emergency_unfreeze_approvals_epoch_idx
  ON private_core.emergency_unfreeze_approvals (scope_key, freeze_epoch);

RESET ROLE;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
SET ROLE core_owner;

GRANT USAGE ON SCHEMA private_core TO cms_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.publication_schedules,
  private_core.emergency_controls
TO cms_runtime;
GRANT SELECT, INSERT ON TABLE
  private_core.emergency_unfreeze_approvals
TO cms_runtime;
REVOKE DELETE ON TABLE
  private_core.publication_schedules,
  private_core.emergency_controls,
  private_core.emergency_unfreeze_approvals
FROM cms_runtime;
REVOKE ALL ON TABLE
  private_core.publication_schedules,
  private_core.emergency_controls,
  private_core.emergency_unfreeze_approvals
FROM PUBLIC;

-- Dedicated scheduled worker identity: read the rows it must revalidate and
-- update EXACTLY the lease/lifecycle columns (contract round 2). updated_at is
-- trigger-maintained by publication_schedules_invariants_trg.
GRANT USAGE ON SCHEMA private_core TO worker_publisher;
GRANT SELECT ON TABLE
  private_core.publication_schedules,
  private_core.emergency_controls,
  private_core.emergency_unfreeze_approvals,
  private_core.articles,
  private_core.article_revisions,
  private_core.revision_workflow,
  private_core.revision_contributors,
  private_core.revision_authors,
  private_core.editorial_profiles,
  private_core.role_grants,
  private_core.users
TO worker_publisher;
GRANT UPDATE (
  state,
  lease_owner,
  lease_expires_at,
  attempt_count,
  last_error
) ON private_core.publication_schedules TO worker_publisher;

RESET ROLE;

-- Lane B owns private_core.approvals (007). When the full 001->009 sequence is
-- applied the table exists; when this lane is exercised in isolation it does
-- not, so the grant is conditional and never creates another lane's table.
SET ROLE core_owner;
DO $$
BEGIN
  IF to_regclass('private_core.approvals') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON TABLE private_core.approvals TO worker_publisher';
  END IF;
END;
$$;
RESET ROLE;

-- Worker actions are audited through the SECURITY DEFINER audit function; the
-- worker writes no audit rows directly.
SET ROLE audit_owner;
GRANT EXECUTE ON FUNCTION audit.record_auth_event(
  uuid, uuid, text, text, text, text, text, text, jsonb
) TO worker_publisher;
RESET ROLE;

-- Integrity check runs BEFORE any trailing RESET ROLE so a direct-SQL applier
-- (which may not use the Node loader) also fails closed on a partial apply.
SET ROLE core_owner;
DO $$
BEGIN
  IF to_regclass('private_core.publication_schedules') IS NULL
     OR to_regclass('private_core.emergency_controls') IS NULL
     OR to_regclass('private_core.emergency_unfreeze_approvals') IS NULL THEN
    RAISE EXCEPTION 'M04 schedules/freeze migration incomplete: required tables missing'
      USING ERRCODE = '42P01';
  END IF;
END;
$$;
RESET ROLE;
