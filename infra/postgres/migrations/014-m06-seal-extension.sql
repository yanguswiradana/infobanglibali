-- M06 / Lane F — 014 v3 seal extension.
-- Forward-only and additive: 001–013 are never rewritten.
--
-- DECLARED DEPENDENCY: this migration adds guards to tables owned by other
-- lanes and therefore depends on:
--   * 007-m04-approvals.sql   -> private_core.approvals (v3 approval override)
--   * 011-m05-media.sql        -> private_core.revision_media
--   * 012/013-m06-*.sql        -> private_core.revision_categories,
--                                 private_core.revision_regions,
--                                 private_core.revision_tags
-- Apply order is 001 → 014 enforced by the deployment runner/test harness.
--
-- Shape contract:
--   * legacy v1/v2 rows:  media_manifest IS NULL AND taxonomy_manifest IS NULL
--   * v3 rows:            both columns are non-null JSON ARRAYS of snapshot
--                         objects (the exact arrays produced by
--                         `buildSealV3` in packages/auth/src/seal-v3.ts)
-- A half-populated pair is rejected. The v3 digest itself lives in
-- sealed_digest; these columns make the approved snapshots auditable.
SET ROLE core_owner;

-- ---------------------------------------------------------------------------
-- 1. Manifest columns
-- ---------------------------------------------------------------------------
ALTER TABLE private_core.article_revisions
  ADD COLUMN IF NOT EXISTS media_manifest jsonb,
  ADD COLUMN IF NOT EXISTS taxonomy_manifest jsonb;

-- Field-level UPDATE: 003 revoked table UPDATE and 005 granted only the four
-- v2 seal columns. The v3 seal update also writes these two manifest columns;
-- without this grant it fails with 42501. The 014 seal trigger still bounds the
-- transition (sealed-only, manifests must equal live rows).
GRANT UPDATE (media_manifest, taxonomy_manifest)
  ON private_core.article_revisions TO cms_runtime;

-- ---------------------------------------------------------------------------
-- 2. Immutable shape validators (usable inside CHECK constraints)
--
-- CHECK constraints cannot contain subqueries, so the array element walk lives
-- in immutable SQL functions. NULL is only valid for legacy rows; the pair
-- constraint below requires both to be NULL or both non-NULL.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.is_valid_media_manifest(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT value IS NULL OR (
    jsonb_typeof(value) = 'array'
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements(value) AS entry
       WHERE jsonb_typeof(entry) IS DISTINCT FROM 'object'
          OR jsonb_typeof(entry -> 'asset') IS DISTINCT FROM 'string'
          OR (entry ->> 'asset') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          OR jsonb_typeof(entry -> 'version') IS DISTINCT FROM 'number'
          OR (entry ->> 'version') !~ '^[1-9][0-9]*$'
          OR jsonb_typeof(entry -> 'variant') IS DISTINCT FROM 'string'
          OR (entry ->> 'variant') !~ '^[A-Za-z0-9._:-]{1,128}$'
          OR jsonb_typeof(entry -> 'checksum') IS DISTINCT FROM 'string'
          OR (entry ->> 'checksum') !~ '^[a-f0-9]{64}$'
          OR jsonb_typeof(entry -> 'license') IS DISTINCT FROM 'string'
          OR length(btrim(entry ->> 'license')) = 0
          OR jsonb_typeof(entry -> 'credit') IS DISTINCT FROM 'string'
          OR length(btrim(entry ->> 'credit')) = 0
          OR jsonb_typeof(entry -> 'alt') IS DISTINCT FROM 'string'
          OR length(btrim(entry ->> 'alt')) = 0
    )
  );
$$;

CREATE OR REPLACE FUNCTION private_core.is_valid_taxonomy_manifest(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT value IS NULL OR (
    jsonb_typeof(value) = 'array'
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements(value) AS entry
       WHERE jsonb_typeof(entry) IS DISTINCT FROM 'object'
          OR jsonb_typeof(entry -> 'kind') IS DISTINCT FROM 'string'
          OR (entry ->> 'kind') NOT IN ('category', 'region', 'tag')
          OR jsonb_typeof(entry -> 'term') IS DISTINCT FROM 'string'
          OR (entry ->> 'term') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          OR jsonb_typeof(entry -> 'version') IS DISTINCT FROM 'number'
          OR (entry ->> 'version') !~ '^[1-9][0-9]*$'
          OR jsonb_typeof(entry -> 'slug') IS DISTINCT FROM 'string'
          OR (entry ->> 'slug') !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
          OR length(entry ->> 'slug') > 120
    )
  );
$$;

REVOKE ALL ON FUNCTION private_core.is_valid_media_manifest(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION private_core.is_valid_taxonomy_manifest(jsonb) FROM PUBLIC;

-- CHECK-constraint functions execute with the privileges of the inserting
-- role, not the table owner. cms_runtime inserts pending revisions through the
-- normal service path, so it must be able to execute both validators. Keep the
-- grants explicit and idempotent (mirrors the 005 seal-column grant style).
GRANT EXECUTE ON FUNCTION private_core.is_valid_media_manifest(jsonb)
  TO cms_runtime;
GRANT EXECUTE ON FUNCTION private_core.is_valid_taxonomy_manifest(jsonb)
  TO cms_runtime;

ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_media_manifest_shape_chk;
ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_media_manifest_shape_chk
  CHECK (private_core.is_valid_media_manifest(media_manifest));

ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_taxonomy_manifest_shape_chk;
ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_taxonomy_manifest_shape_chk
  CHECK (private_core.is_valid_taxonomy_manifest(taxonomy_manifest));

ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_manifest_pair_chk;
ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_manifest_pair_chk
  CHECK ((media_manifest IS NULL) = (taxonomy_manifest IS NULL));

-- 005's integrity shape only knew v1/v2. v3 is sealed-only and must carry both
-- manifests together with the digest and attribution snapshot. Existing
-- v1/v2 rows keep their exact previous acceptance.
ALTER TABLE private_core.article_revisions
  DROP CONSTRAINT IF EXISTS article_revisions_integrity_shape_chk;
ALTER TABLE private_core.article_revisions
  ADD CONSTRAINT article_revisions_integrity_shape_chk CHECK (
    (integrity_version = 'v1'
      AND sealed_digest IS NULL
      AND attribution_manifest IS NULL)
    OR
    (integrity_version = 'v2' AND (
      (sealed_at IS NULL AND sealed_digest IS NULL AND attribution_manifest IS NULL)
      OR
      (sealed_at IS NOT NULL AND sealed_digest IS NOT NULL AND attribution_manifest IS NOT NULL)
    ))
    OR
    (integrity_version = 'v3'
      AND sealed_at IS NOT NULL
      AND sealed_digest IS NOT NULL
      AND attribution_manifest IS NOT NULL
      AND media_manifest IS NOT NULL
      AND taxonomy_manifest IS NOT NULL)
  );

-- ---------------------------------------------------------------------------
-- 3. v3 seal path (override of the 005 seal trigger function)
--
-- 005 is never rewritten. This forward override keeps every v2 invariant and
-- extends the one-way seal update to accept integrity_version='v3':
--   * v3 requires sealed_digest, attribution_manifest and both v3 manifests;
--   * the v3 manifests must equal the live revision_media and classification
--     rows field-for-field (same snapshot projection as buildSealV3), so a
--     mismatched seal cannot be created;
--   * v2 keeps requiring NULL manifests.
-- The existing 003/005 triggers keep pointing at this function (CREATE OR
-- REPLACE preserves the function OID), so no trigger replacement is needed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_article_revision_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  expected_manifest jsonb;
  expected_media_manifest jsonb;
  expected_taxonomy_manifest jsonb;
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
      IF NEW.integrity_version NOT IN ('v2', 'v3')
         OR NEW.sealed_digest IS NULL
         OR NEW.attribution_manifest IS NULL THEN
        RAISE EXCEPTION 'Sealing requires integrity_version v2 or v3, sealed_digest and attribution_manifest'
          USING ERRCODE = '23514';
      END IF;

      IF NEW.integrity_version = 'v2' THEN
        IF NEW.media_manifest IS NOT NULL OR NEW.taxonomy_manifest IS NOT NULL THEN
          RAISE EXCEPTION 'v2 sealing must not carry v3 media/taxonomy manifests'
            USING ERRCODE = '23514';
        END IF;
      ELSE
        IF NEW.media_manifest IS NULL OR NEW.taxonomy_manifest IS NULL THEN
          RAISE EXCEPTION 'v3 sealing requires media_manifest and taxonomy_manifest'
            USING ERRCODE = '23514';
        END IF;

        -- Media snapshot must equal the live membership + asset/variant rows.
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'asset', m.asset_id,
                 'version', a.version,
                 'variant', m.variant_id,
                 'checksum', v.checksum,
                 'license', a.license,
                 'credit', a.credit,
                 'alt', a.alt_text
               ) ORDER BY m.asset_id, m.variant_id), '[]'::jsonb)
          INTO expected_media_manifest
          FROM private_core.revision_media m
          JOIN private_core.media_assets a ON a.id = m.asset_id
          JOIN private_core.media_variants v ON v.id = m.variant_id
         WHERE m.revision_id = NEW.id;

        IF NEW.media_manifest IS DISTINCT FROM expected_media_manifest THEN
          RAISE EXCEPTION 'v3 media manifest must match the live revision media rows'
            USING ERRCODE = '23514';
        END IF;

        -- Taxonomy snapshot must equal the live classification rows.
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'kind', t.kind,
                 'term', t.term_id,
                 'version', t.version,
                 'slug', t.slug
               ) ORDER BY t.kind, t.term_id), '[]'::jsonb)
          INTO expected_taxonomy_manifest
          FROM (
            SELECT 'category'::text AS kind, rc.category_id AS term_id,
                   c.version, c.slug
              FROM private_core.revision_categories rc
              JOIN private_core.categories c ON c.id = rc.category_id
             WHERE rc.revision_id = NEW.id
            UNION ALL
            SELECT 'region'::text, rr.region_id, r.version, r.slug
              FROM private_core.revision_regions rr
              JOIN private_core.regions r ON r.id = rr.region_id
             WHERE rr.revision_id = NEW.id
            UNION ALL
            SELECT 'tag'::text, rt.tag_id, t.version, t.slug
              FROM private_core.revision_tags rt
              JOIN private_core.tags t ON t.id = rt.tag_id
             WHERE rt.revision_id = NEW.id
          ) t;

        IF NEW.taxonomy_manifest IS DISTINCT FROM expected_taxonomy_manifest THEN
          RAISE EXCEPTION 'v3 taxonomy manifest must match the live revision classification rows'
            USING ERRCODE = '23514';
        END IF;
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

-- ---------------------------------------------------------------------------
-- 3b. v3 approval path (override of the 007 approval trigger function)
--
-- 007 is never rewritten. The DB guard now accepts fully sealed v3 revisions:
-- sealed_at + digest + attribution + both manifests, and re-runs the v3 seal
-- check by comparing both manifests against the live membership rows. The v3
-- digest itself was bound at seal time and content/attribution are immutable
-- after seal; the live recheck catches rights/term drift without requiring a
-- JSON canonicalizer in plpgsql. Every v2 invariant is preserved verbatim.
-- ---------------------------------------------------------------------------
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
  expected_media_manifest jsonb;
  expected_taxonomy_manifest jsonb;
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
     OR revision_row.sealed_digest IS NULL
     OR revision_row.attribution_manifest IS NULL THEN
    RAISE EXCEPTION 'Approvals require a fully sealed revision'
      USING ERRCODE = '23514';
  END IF;

  IF revision_row.integrity_version = 'v2' THEN
    IF revision_row.media_manifest IS NOT NULL
       OR revision_row.taxonomy_manifest IS NOT NULL THEN
      RAISE EXCEPTION 'v2 approvals must not carry v3 manifests'
        USING ERRCODE = '23514';
    END IF;
  ELSIF revision_row.integrity_version = 'v3' THEN
    IF revision_row.media_manifest IS NULL
       OR revision_row.taxonomy_manifest IS NULL THEN
      RAISE EXCEPTION 'v3 approvals require both sealed manifests'
        USING ERRCODE = '23514';
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'asset', m.asset_id,
             'version', a.version,
             'variant', m.variant_id,
             'checksum', v.checksum,
             'license', a.license,
             'credit', a.credit,
             'alt', a.alt_text
           ) ORDER BY m.asset_id, m.variant_id), '[]'::jsonb)
      INTO expected_media_manifest
      FROM private_core.revision_media m
      JOIN private_core.media_assets a ON a.id = m.asset_id
      JOIN private_core.media_variants v ON v.id = m.variant_id
     WHERE m.revision_id = NEW.revision_id;

    IF revision_row.media_manifest IS DISTINCT FROM expected_media_manifest THEN
      RAISE EXCEPTION 'v3 approval media manifest no longer matches the live rows'
        USING ERRCODE = '23514';
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'kind', t.kind,
             'term', t.term_id,
             'version', t.version,
             'slug', t.slug
           ) ORDER BY t.kind, t.term_id), '[]'::jsonb)
      INTO expected_taxonomy_manifest
      FROM (
        SELECT 'category'::text AS kind, rc.category_id AS term_id,
               c.version, c.slug
          FROM private_core.revision_categories rc
          JOIN private_core.categories c ON c.id = rc.category_id
         WHERE rc.revision_id = NEW.revision_id
        UNION ALL
        SELECT 'region'::text, rr.region_id, r.version, r.slug
          FROM private_core.revision_regions rr
          JOIN private_core.regions r ON r.id = rr.region_id
         WHERE rr.revision_id = NEW.revision_id
        UNION ALL
        SELECT 'tag'::text, rt.tag_id, t.version, t.slug
          FROM private_core.revision_tags rt
          JOIN private_core.tags t ON t.id = rt.tag_id
         WHERE rt.revision_id = NEW.revision_id
      ) t;

    IF revision_row.taxonomy_manifest IS DISTINCT FROM expected_taxonomy_manifest THEN
      RAISE EXCEPTION 'v3 approval taxonomy manifest no longer matches the live rows'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'Approvals require a fully sealed v2 or v3 revision'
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

-- ---------------------------------------------------------------------------
-- 4. Sealed-revision membership guards
--
-- Every write path (service or direct SQL) is rejected once the target
-- revision has a non-NULL sealed_at. The revision row is re-read under the
-- trigger so a concurrent seal cannot slip between check and write in a
-- committed transaction; the seal transaction locks the revision row.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_sealed_revision_membership()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  old_sealed_at timestamptz;
  new_sealed_at timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT r.sealed_at INTO old_sealed_at
      FROM private_core.article_revisions r
     WHERE r.id = OLD.revision_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Revision % does not exist', OLD.revision_id
        USING ERRCODE = '23503';
    END IF;
    IF old_sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Revision membership is frozen after sealing'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  SELECT r.sealed_at INTO new_sealed_at
    FROM private_core.article_revisions r
   WHERE r.id = NEW.revision_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Revision % does not exist', NEW.revision_id
      USING ERRCODE = '23503';
  END IF;
  IF new_sealed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Revision membership is frozen after sealing'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.revision_id IS DISTINCT FROM OLD.revision_id THEN
    SELECT r.sealed_at INTO old_sealed_at
      FROM private_core.article_revisions r
     WHERE r.id = OLD.revision_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Revision % does not exist', OLD.revision_id
        USING ERRCODE = '23503';
    END IF;
    IF old_sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Revision membership is frozen after sealing'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_sealed_revision_membership() FROM PUBLIC;
-- Trigger functions are normally invoked without an EXECUTE check, but the
-- explicit grant keeps every 014-owned function consistently reachable by the
-- revision-writing role.
GRANT EXECUTE ON FUNCTION private_core.enforce_sealed_revision_membership()
  TO cms_runtime;

DROP TRIGGER IF EXISTS revision_media_seal_guard_trg
  ON private_core.revision_media;
CREATE TRIGGER revision_media_seal_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_media
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_sealed_revision_membership();

DROP TRIGGER IF EXISTS revision_categories_seal_guard_trg
  ON private_core.revision_categories;
CREATE TRIGGER revision_categories_seal_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_categories
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_sealed_revision_membership();

DROP TRIGGER IF EXISTS revision_regions_seal_guard_trg
  ON private_core.revision_regions;
CREATE TRIGGER revision_regions_seal_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_regions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_sealed_revision_membership();

DROP TRIGGER IF EXISTS revision_tags_seal_guard_trg
  ON private_core.revision_tags;
CREATE TRIGGER revision_tags_seal_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_tags
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_sealed_revision_membership();

-- ---------------------------------------------------------------------------
-- 5. Trailing integrity check (direct-SQL appliers fail closed)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'private_core'
       AND table_name = 'article_revisions'
       AND column_name = 'media_manifest'
       AND data_type = 'jsonb'
  ) OR NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'private_core'
       AND table_name = 'article_revisions'
       AND column_name = 'taxonomy_manifest'
       AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION 'M06 seal extension incomplete: manifest columns missing'
      USING ERRCODE = '42P01';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'private_core.article_revisions'::regclass
       AND c.conname = 'article_revisions_media_manifest_shape_chk'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'private_core.article_revisions'::regclass
       AND c.conname = 'article_revisions_taxonomy_manifest_shape_chk'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'private_core.article_revisions'::regclass
       AND c.conname = 'article_revisions_manifest_pair_chk'
  ) THEN
    RAISE EXCEPTION 'M06 seal extension incomplete: manifest constraints missing'
      USING ERRCODE = '42P01';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'private_core.revision_media'::regclass
       AND t.tgname = 'revision_media_seal_guard_trg'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'private_core.revision_categories'::regclass
       AND t.tgname = 'revision_categories_seal_guard_trg'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'private_core.revision_regions'::regclass
       AND t.tgname = 'revision_regions_seal_guard_trg'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'private_core.revision_tags'::regclass
       AND t.tgname = 'revision_tags_seal_guard_trg'
  ) THEN
    RAISE EXCEPTION 'M06 seal extension incomplete: membership guards missing'
      USING ERRCODE = '42P01';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'private_core'
       AND p.proname = 'enforce_article_revision_invariants'
       AND p.prosrc LIKE '%v3 media manifest%'
  ) OR NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'private_core'
       AND p.proname = 'enforce_approval_record_invariants'
       AND p.prosrc LIKE '%v3 approval media manifest%'
  ) OR NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'private_core.article_revisions'::regclass
       AND c.conname = 'article_revisions_integrity_shape_chk'
       AND pg_get_constraintdef(c.oid) LIKE '%''v3''%'
  ) THEN
    RAISE EXCEPTION 'M06 seal extension incomplete: v3 seal/approval overrides missing'
      USING ERRCODE = '42P01';
  END IF;
END;
$$;

RESET ROLE;
