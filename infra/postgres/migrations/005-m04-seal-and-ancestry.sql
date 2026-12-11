-- M04-00 Wave 0 — revision seal, ancestry closure and explicit hash versioning.
-- Forward-only and additive: 001–004 are never rewritten. Re-applying this
-- file is a no-op for already-sealed rows.
--
-- Seal model:
--   * integrity_version 'v1' = legacy content-only hash (sealed legacy rows
--     keep a NULL digest/manifest and are never silently blessed);
--   * integrity_version 'v2' = the revision is sealed and carries a digest
--     plus the attribution manifest frozen at seal time.
--   * sealed_at is non-NULL only for finalized revisions. Unsealed rows (the
--     creation window: revision -> attribution -> seal, one transaction) accept
--     attribution inserts; sealed rows accept no attribution writes and can
--     never be reopened.
--
-- Lineage:
--   * revision_no = 1 <=> base_revision_id IS NULL;
--   * no self-reference;
--   * the base must be a sealed, strictly earlier revision of the same article;
--   * articles.working_revision_id may only point at a sealed revision of the
--     same article (the 003 same-article scope check is kept).
SET ROLE core_owner;

-- 1. Seal columns -----------------------------------------------------------

ALTER TABLE private_core.article_revisions
  ADD COLUMN IF NOT EXISTS integrity_version text NOT NULL DEFAULT 'v1';

ALTER TABLE private_core.article_revisions
  ADD COLUMN IF NOT EXISTS sealed_at timestamptz NULL;

ALTER TABLE private_core.article_revisions
  ADD COLUMN IF NOT EXISTS sealed_digest text NULL;

ALTER TABLE private_core.article_revisions
  ADD COLUMN IF NOT EXISTS attribution_manifest jsonb NULL;

-- 2. Shape constraints ------------------------------------------------------

ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_integrity_shape_chk;

ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_integrity_shape_chk CHECK (
    -- v1 exists only on verified legacy rows produced by the backfill.
    (integrity_version = 'v1' AND sealed_digest IS NULL AND attribution_manifest IS NULL)
    OR
    -- v2 rows are pending (unsealed, no seal fields) during the creation
    -- transaction and complete once the one-way seal update lands.
    (integrity_version = 'v2' AND (
      (sealed_at IS NULL AND sealed_digest IS NULL AND attribution_manifest IS NULL)
      OR
      (sealed_at IS NOT NULL AND sealed_digest IS NOT NULL AND attribution_manifest IS NOT NULL)
    ))
  );

ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_attribution_manifest_chk;

ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_attribution_manifest_chk CHECK (
    attribution_manifest IS NULL
    OR (
      jsonb_typeof(attribution_manifest) = 'object'
      AND jsonb_typeof(attribution_manifest -> 'authors') = 'array'
      AND jsonb_typeof(attribution_manifest -> 'contributors') = 'array'
    )
  );

-- 3. Backfill ---------------------------------------------------------------
-- Every pre-005 revision was finalized under the legacy content-only hash, so
-- it is sealed now but keeps integrity_version='v1' and a NULL digest. This is
-- not a blessing: the Node loader verifies every row with
-- verifyArticleRevisionIntegrity before this file runs and aborts the gate on
-- any mismatch. 003/004 reject UPDATE on article_revisions, so the backfill
-- disables user triggers for the duration of the one-way seal update only.
ALTER TABLE private_core.article_revisions DISABLE TRIGGER USER;

UPDATE private_core.article_revisions
   SET sealed_at = now()
 WHERE sealed_at IS NULL
   AND integrity_version = 'v1';

ALTER TABLE private_core.article_revisions ENABLE TRIGGER USER;

-- v1 is reserved for the verified legacy backfill. Every revision created
-- after this migration must be v2 (inserted pending, then sealed).
ALTER TABLE private_core.article_revisions
  ALTER COLUMN integrity_version SET DEFAULT 'v2';

-- 4. Immutability, one-way seal and working-pointer seal --------------------

CREATE OR REPLACE FUNCTION private_core.enforce_article_revision_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  expected_manifest jsonb;
BEGIN
  IF TG_TABLE_NAME = 'article_revisions' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Article revisions are immutable; changes require a new revision'
        USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
      -- v1 is reserved for verified legacy backfill. New rows are v2 pending
      -- (unsealed) and become complete through the one-way seal update below.
      IF NEW.integrity_version = 'v1' THEN
        RAISE EXCEPTION 'New revisions must use integrity_version v2; v1 is reserved for verified legacy rows'
          USING ERRCODE = '23514';
      END IF;
      IF NEW.sealed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Revisions are sealed through the one-way seal update, not on insert'
          USING ERRCODE = '23514';
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.article_id IS DISTINCT FROM OLD.article_id THEN
        RAISE EXCEPTION 'Revision article binding is immutable'
          USING ERRCODE = '23514';
      END IF;
      IF OLD.sealed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Sealed revisions are immutable; reopening is not permitted'
          USING ERRCODE = '23514';
      END IF;
      IF NEW.sealed_at IS NULL THEN
        RAISE EXCEPTION 'Article revisions only accept the one-way sealing update'
          USING ERRCODE = '23514';
      END IF;
      IF NEW.integrity_version IS DISTINCT FROM 'v2'
         OR NEW.sealed_digest IS NULL
         OR NEW.attribution_manifest IS NULL THEN
        RAISE EXCEPTION 'Sealing requires integrity_version v2, sealed_digest and attribution_manifest'
          USING ERRCODE = '23514';
      END IF;

      -- The frozen manifest must describe the live attribution rows exactly:
      -- authors in author_order, contributors deduplicated and sorted. This
      -- makes a mismatched seal impossible to create (and therefore
      -- impossible to strand a revision in a permanent MANIFEST_MISMATCH).
      SELECT jsonb_build_object(
        'authors', COALESCE((
          SELECT jsonb_agg(p.user_id ORDER BY a.author_order)
          FROM private_core.revision_authors a
          JOIN private_core.editorial_profiles p ON p.id = a.profile_id
          WHERE a.revision_id = NEW.id
        ), '[]'::jsonb),
        'contributors', COALESCE((
          SELECT jsonb_agg(DISTINCT c.user_id ORDER BY c.user_id)
          FROM private_core.revision_contributors c
          WHERE c.revision_id = NEW.id
        ), '[]'::jsonb)
      )
      INTO expected_manifest;

      IF NEW.attribution_manifest IS DISTINCT FROM expected_manifest THEN
        RAISE EXCEPTION 'Attribution manifest must match the live attribution rows'
          USING ERRCODE = '23514';
      END IF;

      IF NEW.revision_no IS DISTINCT FROM OLD.revision_no
         OR NEW.base_revision_id IS DISTINCT FROM OLD.base_revision_id
         OR NEW.schema_version IS DISTINCT FROM OLD.schema_version
         OR NEW.content IS DISTINCT FROM OLD.content
         OR NEW.title IS DISTINCT FROM OLD.title
         OR NEW.summary IS DISTINCT FROM OLD.summary
         OR NEW.seo_title IS DISTINCT FROM OLD.seo_title
         OR NEW.seo_description IS DISTINCT FROM OLD.seo_description
         OR NEW.article_type IS DISTINCT FROM OLD.article_type
         OR NEW.risk_flags IS DISTINCT FROM OLD.risk_flags
         OR NEW.embargo_at IS DISTINCT FROM OLD.embargo_at
         OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
         OR NEW.creator_user_id IS DISTINCT FROM OLD.creator_user_id
         OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Sealing may only set seal columns; revision content and lineage are immutable'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME IN ('revision_contributors', 'revision_authors') THEN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      RAISE EXCEPTION 'Table % is immutable; changes require a new revision', TG_TABLE_NAME
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- The working pointer keeps the 003 same-article rule and adds the seal rule.
  -- Nested so NEW.working_revision_id is only resolved for articles rows.
  IF TG_TABLE_NAME = 'articles' AND TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.working_revision_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
        FROM private_core.article_revisions r
        WHERE r.id = NEW.working_revision_id
          AND r.article_id = NEW.id
          AND r.sealed_at IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'Working revision must be a sealed revision of the same article'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_article_revision_invariants() FROM PUBLIC;

-- 5. Lineage (kept 004 function name, tightened) ----------------------------

CREATE OR REPLACE FUNCTION private_core.enforce_revision_ancestry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_TABLE_NAME = 'article_revisions' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.base_revision_id IS NOT DISTINCT FROM NEW.id THEN
        RAISE EXCEPTION 'A revision cannot use itself as its base'
          USING ERRCODE = '23514';
      END IF;

      IF (NEW.revision_no = 1) <> (NEW.base_revision_id IS NULL) THEN
        RAISE EXCEPTION 'Revision 1 must have no base and later revisions must have one'
          USING ERRCODE = '23514';
      END IF;

      IF NEW.base_revision_id IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM private_core.article_revisions base
          WHERE base.id = NEW.base_revision_id
            AND base.article_id = NEW.article_id
            AND base.sealed_at IS NOT NULL
            AND base.revision_no = NEW.revision_no - 1
        ) THEN
          RAISE EXCEPTION 'Base revision must be the latest sealed revision of the same article'
            USING ERRCODE = '23514';
        END IF;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.article_id IS DISTINCT FROM OLD.article_id
         OR NEW.revision_no IS DISTINCT FROM OLD.revision_no
         OR NEW.base_revision_id IS DISTINCT FROM OLD.base_revision_id THEN
        RAISE EXCEPTION 'Revision lineage is immutable'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_revision_ancestry() FROM PUBLIC;

CREATE OR REPLACE TRIGGER article_revisions_lineage_trg
  BEFORE INSERT OR UPDATE ON private_core.article_revisions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_revision_ancestry();

-- The 003 immutable trigger only covers UPDATE/DELETE; INSERT needs its own
-- guard so a direct sealed or v2 row cannot bypass the creation sequence.
DROP TRIGGER IF EXISTS article_revisions_seal_insert_trg
  ON private_core.article_revisions;
CREATE TRIGGER article_revisions_seal_insert_trg
  BEFORE INSERT ON private_core.article_revisions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_article_revision_invariants();

-- 6. Attribution freeze at seal --------------------------------------------
-- Supersedes 004's MAX(revision_no) rule: membership may only be written while
-- the target revision is still unsealed, which is exactly the creation
-- transaction for both the newest and future superseded revisions.
CREATE OR REPLACE FUNCTION private_core.enforce_attribution_seal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private_core.article_revisions target
      WHERE target.id = NEW.revision_id
        AND target.sealed_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Attribution is frozen once a revision is sealed'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_attribution_seal() FROM PUBLIC;

DROP TRIGGER IF EXISTS revision_contributors_newest_only_trg
  ON private_core.revision_contributors;
DROP TRIGGER IF EXISTS revision_authors_newest_only_trg
  ON private_core.revision_authors;

DROP TRIGGER IF EXISTS revision_contributors_sealed_trg
  ON private_core.revision_contributors;
CREATE TRIGGER revision_contributors_sealed_trg
  BEFORE INSERT ON private_core.revision_contributors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_attribution_seal();

DROP TRIGGER IF EXISTS revision_authors_sealed_trg
  ON private_core.revision_authors;
CREATE TRIGGER revision_authors_sealed_trg
  BEFORE INSERT ON private_core.revision_authors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_attribution_seal();

-- 7. Field privileges -------------------------------------------------------
-- Sealing is the only update the service performs on article_revisions. The
-- table-level UPDATE/DELETE revocation from 003 stays; only the four seal
-- columns are writable by cms_runtime, and the trigger above restricts that
-- write to the one-way seal transition.
REVOKE UPDATE (
  integrity_version,
  sealed_at,
  sealed_digest,
  attribution_manifest
) ON private_core.article_revisions FROM cms_runtime;

GRANT UPDATE (
  integrity_version,
  sealed_at,
  sealed_digest,
  attribution_manifest
) ON private_core.article_revisions TO cms_runtime;

RESET ROLE;
