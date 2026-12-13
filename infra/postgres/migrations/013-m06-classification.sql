-- M06 Lane D — revision-scoped classification.
-- Forward-only and additive: 001–012 are never rewritten.
--
-- Drafts may be incomplete: these tables accept zero rows. Exactly one primary
-- category, at most three secondary categories, and at most ten tags are
-- enforced at write/submission time by the service plus the triggers below.
-- Sealed revisions cannot be reclassified; a new revision is required.
SET ROLE core_owner;

-- 1. Revision categories ----------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.revision_categories (
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  category_id uuid NOT NULL
    REFERENCES private_core.categories(id) ON DELETE RESTRICT,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revision_categories_pk PRIMARY KEY (revision_id, category_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS revision_categories_one_primary_uq
  ON private_core.revision_categories (revision_id)
  WHERE is_primary;

CREATE INDEX IF NOT EXISTS revision_categories_category_idx
  ON private_core.revision_categories (category_id);

-- 2. Revision regions -------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.revision_regions (
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  region_id uuid NOT NULL
    REFERENCES private_core.regions(id) ON DELETE RESTRICT,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revision_regions_pk PRIMARY KEY (revision_id, region_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS revision_regions_one_primary_uq
  ON private_core.revision_regions (revision_id)
  WHERE is_primary;

CREATE INDEX IF NOT EXISTS revision_regions_region_idx
  ON private_core.revision_regions (region_id);

-- 3. Revision tags ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.revision_tags (
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  tag_id uuid NOT NULL
    REFERENCES private_core.tags(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revision_tags_pk PRIMARY KEY (revision_id, tag_id)
);

CREATE INDEX IF NOT EXISTS revision_tags_tag_idx
  ON private_core.revision_tags (tag_id);

-- 4. Count / primary guards -------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_revision_category_limits()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  total integer;
  primaries integer;
  secondaries integer;
BEGIN
  -- Serialize concurrent inserts for the same revision so the count checks
  -- cannot both observe a pre-limit snapshot.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('revision_categories:' || NEW.revision_id::text, 0)
  );

  SELECT count(*), count(*) FILTER (WHERE is_primary)
    INTO total, primaries
    FROM private_core.revision_categories
   WHERE revision_id = NEW.revision_id;

  IF NEW.is_primary AND primaries >= 1 THEN
    RAISE EXCEPTION 'Only one primary category is allowed per revision'
      USING ERRCODE = '23505';
  END IF;

  IF total >= 4 THEN
    RAISE EXCEPTION 'At most four categories are allowed per revision'
      USING ERRCODE = '23514';
  END IF;

  secondaries := total - primaries;
  IF NOT NEW.is_primary AND secondaries >= 3 THEN
    RAISE EXCEPTION 'At most three secondary categories are allowed'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_revision_category_limits() FROM PUBLIC;

DROP TRIGGER IF EXISTS revision_categories_limits_trg
  ON private_core.revision_categories;
CREATE TRIGGER revision_categories_limits_trg
  BEFORE INSERT ON private_core.revision_categories
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_revision_category_limits();

CREATE OR REPLACE FUNCTION private_core.enforce_revision_tag_limits()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  total integer;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('revision_tags:' || NEW.revision_id::text, 0)
  );

  SELECT count(*) INTO total
    FROM private_core.revision_tags
   WHERE revision_id = NEW.revision_id;

  IF total >= 10 THEN
    RAISE EXCEPTION 'At most ten tags are allowed per revision'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_revision_tag_limits() FROM PUBLIC;

DROP TRIGGER IF EXISTS revision_tags_limits_trg ON private_core.revision_tags;
CREATE TRIGGER revision_tags_limits_trg
  BEFORE INSERT ON private_core.revision_tags
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_revision_tag_limits();

-- Classification is replaceable while the revision is unsealed; the one-way
-- seal freezes the exact membership rows. Every path (service or direct SQL)
-- is rejected after seal.
CREATE OR REPLACE FUNCTION private_core.enforce_classification_unsealed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  target_revision uuid;
  is_sealed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_revision := OLD.revision_id;
  ELSE
    target_revision := NEW.revision_id;
  END IF;

  SELECT (r.sealed_at IS NOT NULL OR r.integrity_version = 'v3')
    INTO is_sealed
    FROM private_core.article_revisions r
   WHERE r.id = target_revision;

  IF is_sealed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Classification is frozen by the revision seal'
      USING ERRCODE = '23514';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_classification_unsealed() FROM PUBLIC;

DROP TRIGGER IF EXISTS revision_categories_unsealed_trg
  ON private_core.revision_categories;
CREATE TRIGGER revision_categories_unsealed_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_categories
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_classification_unsealed();

DROP TRIGGER IF EXISTS revision_regions_unsealed_trg
  ON private_core.revision_regions;
CREATE TRIGGER revision_regions_unsealed_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_regions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_classification_unsealed();

DROP TRIGGER IF EXISTS revision_tags_unsealed_trg
  ON private_core.revision_tags;
CREATE TRIGGER revision_tags_unsealed_trg
  BEFORE INSERT OR UPDATE OR DELETE ON private_core.revision_tags
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_classification_unsealed();

RESET ROLE;

-- 5. Runtime privileges -----------------------------------------------------
SET ROLE core_owner;

GRANT SELECT, INSERT, DELETE ON TABLE
  private_core.revision_categories,
  private_core.revision_regions,
  private_core.revision_tags
TO cms_runtime;

REVOKE UPDATE, TRUNCATE ON TABLE
  private_core.revision_categories,
  private_core.revision_regions,
  private_core.revision_tags
FROM cms_runtime;

-- Publication eligibility revalidation reads the bound memberships.
GRANT SELECT ON TABLE
  private_core.revision_categories,
  private_core.revision_regions,
  private_core.revision_tags
TO worker_publisher;

REVOKE ALL ON TABLE
  private_core.revision_categories,
  private_core.revision_regions,
  private_core.revision_tags
FROM PUBLIC;

RESET ROLE;
