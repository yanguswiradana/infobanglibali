-- M04 WF-03 — exact-revision approval records (append-only).
--
-- An approval binds article + sealed revision + sealed digest + policy version
-- + stage + immutable approver user id + active grant + decision. Rows are
-- append-only: supersession is computed from `revision_id != working revision`,
-- never marked, so no runtime role may UPDATE or DELETE here.
--
-- Forward-only and additive: 001–006 are never rewritten.
SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL
    REFERENCES private_core.articles (id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions (id) ON DELETE RESTRICT,
  sealed_digest text NOT NULL,
  policy_version text NOT NULL,
  stage text NOT NULL,
  approver_user_id uuid NOT NULL
    REFERENCES private_core.users (id) ON DELETE RESTRICT,
  grant_id uuid NOT NULL
    REFERENCES private_core.role_grants (id) ON DELETE RESTRICT,
  decision text NOT NULL DEFAULT 'approved',
  decided_at timestamptz NOT NULL DEFAULT now(),
  facts_verified boolean NOT NULL DEFAULT false,
  CONSTRAINT approvals_sealed_digest_shape_chk CHECK (
    sealed_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT approvals_stage_chk CHECK (
    stage IN ('standard', 'high1', 'high2', 'breaking2')
  ),
  CONSTRAINT approvals_decision_chk CHECK (decision = 'approved'),
  CONSTRAINT approvals_policy_version_shape_chk CHECK (
    length(policy_version) BETWEEN 1 AND 64
  )
);

-- One effective approval per required stage/actor (contract §1). The stronger
-- "no duplicate identity across stages" rule is enforced by the trigger below.
CREATE UNIQUE INDEX IF NOT EXISTS approvals_article_stage_approver_uq
  ON private_core.approvals (article_id, stage, approver_user_id);

CREATE INDEX IF NOT EXISTS approvals_revision_idx
  ON private_core.approvals (revision_id);

CREATE INDEX IF NOT EXISTS approvals_article_decided_idx
  ON private_core.approvals (article_id, decided_at);

-- Invariants enforced in the database so no application bug or direct grant
-- can mint an approval that points at a different revision, an unsealed or
-- tampered snapshot, a stale identity, or a revoked grant.
CREATE OR REPLACE FUNCTION private_core.enforce_approval_record_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  revision_row private_core.article_revisions%ROWTYPE;
  grant_row private_core.role_grants%ROWTYPE;
  contributor_exists boolean;
  author_exists boolean;
  duplicate_stage boolean;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Approvals are append-only; supersession is computed, never marked'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO revision_row
    FROM private_core.article_revisions
   WHERE id = NEW.revision_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval revision does not exist'
      USING ERRCODE = '23503';
  END IF;

  IF revision_row.article_id IS DISTINCT FROM NEW.article_id THEN
    RAISE EXCEPTION 'Approval revision does not belong to the article'
      USING ERRCODE = '23514';
  END IF;

  IF revision_row.sealed_at IS NULL
     OR revision_row.integrity_version IS DISTINCT FROM 'v2'
     OR revision_row.sealed_digest IS NULL
     OR revision_row.attribution_manifest IS NULL THEN
    RAISE EXCEPTION 'Approvals require a fully sealed v2 revision'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.sealed_digest IS DISTINCT FROM revision_row.sealed_digest THEN
    RAISE EXCEPTION 'Approval digest does not match the sealed revision'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO grant_row
    FROM private_core.role_grants
   WHERE id = NEW.grant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval grant does not exist'
      USING ERRCODE = '23503';
  END IF;

  IF grant_row.user_id IS DISTINCT FROM NEW.approver_user_id
     OR grant_row.revoked_at IS NOT NULL
     OR grant_row.role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Approval requires the approver''s live Admin grant'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.approver_user_id = revision_row.creator_user_id THEN
    RAISE EXCEPTION 'An actor cannot approve their own revision'
      USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM private_core.revision_contributors c
     WHERE c.revision_id = NEW.revision_id
       AND c.user_id = NEW.approver_user_id
  ) INTO contributor_exists;

  SELECT EXISTS (
    SELECT 1
      FROM private_core.revision_authors a
      JOIN private_core.editorial_profiles p ON p.id = a.profile_id
     WHERE a.revision_id = NEW.revision_id
       AND p.user_id = NEW.approver_user_id
  ) INTO author_exists;

  IF contributor_exists OR author_exists THEN
    RAISE EXCEPTION 'A material contributor cannot approve the revision'
      USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM private_core.approvals a
     WHERE a.article_id = NEW.article_id
       AND a.revision_id = NEW.revision_id
       AND a.approver_user_id = NEW.approver_user_id
  ) INTO duplicate_stage;

  IF duplicate_stage THEN
    RAISE EXCEPTION 'One actor cannot satisfy more than one approval stage on the same revision'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.stage IN ('high2', 'breaking2') AND NOT NEW.facts_verified THEN
    RAISE EXCEPTION 'Second high-risk approval requires verified facts'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_approval_record_invariants()
  FROM PUBLIC;

DROP TRIGGER IF EXISTS approvals_guard_trg ON private_core.approvals;
CREATE TRIGGER approvals_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.approvals
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_approval_record_invariants();

REVOKE ALL ON TABLE private_core.approvals FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE private_core.approvals TO cms_runtime;
REVOKE UPDATE, DELETE ON TABLE private_core.approvals FROM cms_runtime;

RESET ROLE;
