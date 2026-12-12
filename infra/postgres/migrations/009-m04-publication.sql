-- M04 Wave 1 Lane D — transactional publication records, idempotency and the
-- isolated synthetic projection. Forward-only and additive: 001–008 are never
-- rewritten.
--
-- This migration also removes the M03 draft-only blockers by their explicit
-- constraint names (verified against 003):
--   * articles_publication_state_check  (publication_state = 'draft')
--   * articles_m03_no_publication_chk   (published_revision_id IS NULL)
-- Publication state afterwards is service-owned over
-- (draft, scheduled, published, withdrawn).
--
-- Identity expectations:
--   * cms_runtime   — manual publish: INSERT on events/corrections/withdrawals/
--                     outbox, UPDATE on the article pointer/state/version and
--                     the synthetic projection only. Never UPDATE/DELETE on
--                     append-only publication records.
--   * worker_publisher — scheduled execution: same publication writes plus
--                     SELECT reads needed for revalidation, the article
--                     pointer/state/version UPDATE, outbox lease claim columns
--                     only, and no UPDATE/DELETE on append-only records.
--   * portal_reader — no grants on any table created here.
SET ROLE core_owner;

-- 1. Remove the M03 draft-only blockers -------------------------------------
ALTER TABLE private_core.articles
  DROP CONSTRAINT IF EXISTS articles_publication_state_check;

ALTER TABLE private_core.articles
  DROP CONSTRAINT IF EXISTS articles_m03_no_publication_chk;

ALTER TABLE private_core.articles
  ADD CONSTRAINT articles_publication_state_check
  CHECK (publication_state IN ('draft', 'scheduled', 'published', 'withdrawn'));

-- 2. Append-only publication event log --------------------------------------
CREATE TABLE IF NOT EXISTS private_core.publication_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  sealed_digest text NOT NULL,
  from_state text NOT NULL CHECK (from_state IN ('draft', 'scheduled', 'published', 'withdrawn')),
  to_state text NOT NULL CHECK (to_state IN ('draft', 'scheduled', 'published', 'withdrawn')),
  actor_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  grant_id uuid NOT NULL REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_events_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS publication_events_article_created_idx
  ON private_core.publication_events (article_id, created_at DESC);

-- 3. Corrections (new draft revision linked to the superseded publication) ---
CREATE TABLE IF NOT EXISTS private_core.corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  supersedes_revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000),
  notice_text text NOT NULL CHECK (char_length(notice_text) BETWEEN 1 AND 2000),
  actor_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT corrections_distinct_revisions_chk
    CHECK (revision_id <> supersedes_revision_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS corrections_revision_unique_idx
  ON private_core.corrections (revision_id);

CREATE INDEX IF NOT EXISTS corrections_article_created_idx
  ON private_core.corrections (article_id, created_at DESC);

-- 4. Withdrawals (reason + dated notice; published history is preserved) ----
CREATE TABLE IF NOT EXISTS private_core.withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000),
  notice_text text NOT NULL CHECK (char_length(notice_text) BETWEEN 1 AND 2000),
  actor_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  withdrawn_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS withdrawals_article_created_idx
  ON private_core.withdrawals (article_id, withdrawn_at DESC);

-- 5. Isolated synthetic projection (never a real public projection table) ---
CREATE TABLE IF NOT EXISTS private_core.synthetic_projection (
  article_id uuid PRIMARY KEY REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  sealed_digest text NOT NULL,
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Transactional outbox ---------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  idempotency_key text NOT NULL,
  claimed_by text NULL,
  claimed_until timestamptz NULL,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS outbox_claim_idx
  ON private_core.outbox (claimed_until, created_at);

-- 7. Append-only enforcement for the publication event log ------------------
CREATE OR REPLACE FUNCTION private_core.enforce_publication_event_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  RAISE EXCEPTION 'publication_events is append-only'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_publication_event_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS publication_events_append_only_trg
  ON private_core.publication_events;
CREATE TRIGGER publication_events_append_only_trg
  BEFORE UPDATE OR DELETE ON private_core.publication_events
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_publication_event_append_only();

-- 8. Privileges -------------------------------------------------------------
GRANT USAGE ON SCHEMA private_core TO worker_publisher;

-- 8a. Manual publish identity (cms_runtime) ---------------------------------
GRANT SELECT, INSERT ON TABLE
  private_core.publication_events,
  private_core.corrections,
  private_core.withdrawals,
  private_core.outbox
TO cms_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private_core.synthetic_projection
TO cms_runtime;

-- Pointer/state/version/updated_at only for the publication transition.
GRANT UPDATE (
  published_revision_id,
  publication_state,
  version,
  updated_at
) ON private_core.articles TO cms_runtime;

-- 8b. Scheduled publish identity (worker_publisher) -------------------------
GRANT SELECT ON TABLE
  private_core.articles,
  private_core.article_revisions,
  private_core.revision_workflow,
  private_core.revision_contributors,
  private_core.revision_authors,
  private_core.editorial_profiles,
  private_core.approvals,
  private_core.publication_schedules,
  private_core.emergency_controls,
  private_core.role_grants
TO worker_publisher;

GRANT UPDATE (
  published_revision_id,
  publication_state,
  version,
  updated_at
) ON private_core.articles TO worker_publisher;

GRANT SELECT, INSERT ON TABLE
  private_core.publication_events,
  private_core.corrections,
  private_core.withdrawals,
  private_core.outbox
TO worker_publisher;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private_core.synthetic_projection
TO worker_publisher;

-- Outbox claim columns only; attempts tracks delivery attempts.
GRANT UPDATE (claimed_by, claimed_until, attempts)
  ON private_core.outbox TO worker_publisher;

-- No UPDATE/DELETE on append-only history, and no write to the private
-- revision/user tables for either runtime identity.
REVOKE UPDATE, DELETE ON TABLE
  private_core.publication_events,
  private_core.corrections,
  private_core.withdrawals
FROM cms_runtime, worker_publisher;

REVOKE DELETE ON TABLE private_core.outbox
FROM cms_runtime, worker_publisher;

REVOKE ALL ON TABLE
  private_core.publication_events,
  private_core.corrections,
  private_core.withdrawals,
  private_core.synthetic_projection,
  private_core.outbox
FROM PUBLIC, portal_reader;

RESET ROLE;

-- Scheduled publish is still an audited publication transition. The audit
-- function is SECURITY DEFINER and only appends to audit.audit_events, so the
-- worker gains no direct table privilege. The audit schema/function are owned
-- by audit_owner, not core_owner.
SET ROLE audit_owner;
GRANT USAGE ON SCHEMA audit TO worker_publisher;
GRANT EXECUTE ON FUNCTION audit.record_auth_event(
  uuid, uuid, text, text, text, text, text, text, jsonb
) TO worker_publisher;
RESET ROLE;
