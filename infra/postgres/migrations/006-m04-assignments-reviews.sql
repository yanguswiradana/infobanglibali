-- M04 Wave 1 (Lane A) — assignment persistence and review records.
-- Forward-only and additive: 001–005 are never rewritten. The 003 review_state
-- CHECK is replaced by explicit constraint name only after verification that
-- 003 created `revision_workflow_review_state_check`.
--
-- Scope:
--   * assignments: article / assignee / assigner / deadline / priority / state /
--     brief / optimistic version.
--   * reviews: append-only review decisions bound to an exact revision.
--   * revision_workflow.review_state: whitelist only; the normative transition
--     registry remains service-enforced (Lane A).
SET ROLE core_owner;

-- 1. Review-state whitelist (003 inline CHECK is `revision_workflow_review_state_check`).
ALTER TABLE private_core.revision_workflow
  DROP CONSTRAINT IF EXISTS revision_workflow_review_state_check;

ALTER TABLE private_core.revision_workflow
  DROP CONSTRAINT IF EXISTS revision_workflow_review_state_chk;

ALTER TABLE private_core.revision_workflow
  ADD CONSTRAINT revision_workflow_review_state_chk CHECK (
    review_state IN (
      'draft',
      'in_review',
      'changes_requested',
      'approved',
      'rejected'
    )
  );

-- 2. Assignments ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  assignee_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  assigner_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  deadline timestamptz NULL,
  priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  state text NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'done', 'revoked')),
  brief text NOT NULL DEFAULT '',
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS assignments_article_id_idx
  ON private_core.assignments (article_id);

CREATE INDEX IF NOT EXISTS assignments_assignee_state_idx
  ON private_core.assignments (assignee_user_id, state);

CREATE INDEX IF NOT EXISTS assignments_assignee_deadline_idx
  ON private_core.assignments (assignee_user_id, deadline)
  WHERE state = 'open';

-- One live assignment per article/assignee; revocation frees the slot for a
-- later reassignment while preserving the revoked history row.
CREATE UNIQUE INDEX IF NOT EXISTS assignments_article_assignee_open_unique
  ON private_core.assignments (article_id, assignee_user_id)
  WHERE state = 'open';

-- 3. Reviews (append-only audit of review decisions) ------------------------
CREATE TABLE IF NOT EXISTS private_core.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  reviewer_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  decision text NOT NULL CHECK (
    decision IN ('submitted', 'commented', 'changes_requested', 'rejected')
  ),
  body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reviews_article_time_idx
  ON private_core.reviews (article_id, created_at DESC);

CREATE INDEX IF NOT EXISTS reviews_revision_idx
  ON private_core.reviews (revision_id);

CREATE OR REPLACE FUNCTION private_core.enforce_review_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  RAISE EXCEPTION 'Reviews are append-only; decisions cannot be changed or removed'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_review_immutability() FROM PUBLIC;

DROP TRIGGER IF EXISTS reviews_immutable_trg ON private_core.reviews;
CREATE TRIGGER reviews_immutable_trg
  BEFORE UPDATE OR DELETE ON private_core.reviews
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_review_immutability();

RESET ROLE;

-- 4. Runtime privileges -----------------------------------------------------
SET ROLE core_owner;

GRANT SELECT, INSERT, UPDATE ON TABLE private_core.assignments TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.assignments FROM cms_runtime;

GRANT SELECT, INSERT ON TABLE private_core.reviews TO cms_runtime;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE private_core.reviews FROM cms_runtime;

REVOKE ALL ON TABLE private_core.assignments, private_core.reviews FROM PUBLIC;

RESET ROLE;
