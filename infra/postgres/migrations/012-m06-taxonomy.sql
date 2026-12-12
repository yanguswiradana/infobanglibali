-- M06 Lane D — taxonomy identity, hierarchy, aliases and redirects.
-- Forward-only and additive: 001–011 are never rewritten.
--
-- Scope:
--   * categories: independent editorial taxonomy, root + at most two levels.
--   * regions: administrative hierarchy, at most four levels. No official
--     dataset is embedded; Bangli/Kintamani/Susut/Tembuku rows are synthetic
--     fixtures created through the service or tests.
--   * tags: controlled vocabulary. `suggested` is a moderation state, never an
--     open/public write path.
--   * tag_aliases: normalized alias unique inside a namespace.
--   * redirects: internal paths only (never scheme-relative or absolute URLs).
--
-- Cycle and depth rejection is enforced by triggers here and re-checked by the
-- service under row/advisory locks so concurrent moves cannot race a cycle in.
SET ROLE core_owner;

-- 1. Categories -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid REFERENCES private_core.categories(id) ON DELETE RESTRICT,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name text NOT NULL CHECK (
    length(btrim(name)) > 0
    AND name !~ '[<>]'
    AND name !~* '(https?://|www\.)'
  ),
  state text NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'archived')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_no_self_parent_chk CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX IF NOT EXISTS categories_parent_id_idx
  ON private_core.categories (parent_id);

CREATE INDEX IF NOT EXISTS categories_state_idx
  ON private_core.categories (state);

-- Slugs are constrained lowercase but uniqueness is declared case-insensitive
-- explicitly so direct imports cannot bypass the service normalization.
CREATE UNIQUE INDEX IF NOT EXISTS categories_slug_lower_uq
  ON private_core.categories (lower(slug));

-- 2. Regions ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.regions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid REFERENCES private_core.regions(id) ON DELETE RESTRICT,
  admin_code text NOT NULL UNIQUE
    CHECK (admin_code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name text NOT NULL CHECK (
    length(btrim(name)) > 0
    AND name !~ '[<>]'
    AND name !~* '(https?://|www\.)'
  ),
  state text NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'archived')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT regions_no_self_parent_chk CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX IF NOT EXISTS regions_parent_id_idx
  ON private_core.regions (parent_id);

CREATE INDEX IF NOT EXISTS regions_state_idx
  ON private_core.regions (state);

CREATE UNIQUE INDEX IF NOT EXISTS regions_slug_lower_uq
  ON private_core.regions (lower(slug));

-- 3. Tags and aliases -------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name text NOT NULL CHECK (
    length(btrim(name)) > 0
    AND name !~ '[<>]'
    AND name !~* '(https?://|www\.)'
  ),
  state text NOT NULL DEFAULT 'active'
    CHECK (state IN ('suggested', 'active', 'archived')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Controlled tags have normalized unique names within the vocabulary.
CREATE UNIQUE INDEX IF NOT EXISTS tags_name_normalized_uq
  ON private_core.tags ((lower(btrim(name))));

CREATE INDEX IF NOT EXISTS tags_state_idx ON private_core.tags (state);

CREATE UNIQUE INDEX IF NOT EXISTS tags_slug_lower_uq
  ON private_core.tags (lower(slug));

CREATE TABLE IF NOT EXISTS private_core.tag_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace text NOT NULL
    CHECK (namespace ~ '^[a-z][a-z0-9_-]{1,15}$'),
  alias text NOT NULL CHECK (
    length(btrim(alias)) > 0
    AND alias !~ '[<>]'
    AND alias !~* '(https?://|www\.)'
  ),
  tag_id uuid NOT NULL REFERENCES private_core.tags(id) ON DELETE RESTRICT,
  created_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tag_aliases_namespace_alias_unique UNIQUE (namespace, alias)
);

CREATE INDEX IF NOT EXISTS tag_aliases_tag_id_idx
  ON private_core.tag_aliases (tag_id);

-- Alias identity is case-insensitive within a namespace, matching the
-- service's normalized alias lookup.
CREATE UNIQUE INDEX IF NOT EXISTS tag_aliases_namespace_alias_lower_uq
  ON private_core.tag_aliases (lower(namespace), lower(alias));

-- 4. Redirect records (internal paths only) ---------------------------------
CREATE TABLE IF NOT EXISTS private_core.redirects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace text NOT NULL
    CHECK (namespace ~ '^[a-z][a-z0-9_-]{1,31}$'),
  old_path text NOT NULL UNIQUE
    CHECK (length(old_path) <= 500
           AND old_path ~ '^/[A-Za-z0-9._~%/-]+$'
           AND old_path NOT LIKE '//%'
           AND old_path NOT LIKE '%://%'
           AND old_path NOT LIKE '%..%'),
  target_kind text NOT NULL
    CHECK (target_kind IN ('category', 'region', 'tag', 'article')),
  target_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'inactive')),
  created_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS redirects_target_idx
  ON private_core.redirects (target_kind, target_id);

-- PostgreSQL limits regex repetition counts, so path length is bounded by
-- length() instead. Re-assert the constraint so an earlier shape is replaced.
ALTER TABLE private_core.redirects
  DROP CONSTRAINT IF EXISTS redirects_old_path_check;
ALTER TABLE private_core.redirects
  ADD CONSTRAINT redirects_old_path_check CHECK (
    length(old_path) <= 500
    AND old_path ~ '^/[A-Za-z0-9._~%/-]+$'
    AND old_path NOT LIKE '//%'
    AND old_path NOT LIKE '%://%'
    AND old_path NOT LIKE '%..%'
  );

-- 5. Conditional merge proposals -------------------------------------------
-- taxonomy.merge / taxonomy.publish are CONDITIONAL Admin operations. A
-- proposal records the exact source/target versions and proposer so the
-- executing Admin must be a different actor with fresh step-up authentication.
CREATE TABLE IF NOT EXISTS private_core.taxonomy_merge_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_hash text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('category', 'region', 'tag')),
  source_id uuid NOT NULL,
  source_version bigint NOT NULL CHECK (source_version >= 1),
  target_id uuid NOT NULL,
  target_version bigint NOT NULL CHECK (target_version >= 1),
  impact jsonb NOT NULL DEFAULT '{}'::jsonb,
  proposed_by_user_id uuid NOT NULL
    REFERENCES private_core.users(id) ON DELETE RESTRICT,
  proposed_by_grant_id uuid NOT NULL
    REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'applied', 'cancelled')),
  decided_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  decided_by_grant_id uuid REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT taxonomy_merge_proposals_distinct_terms_chk
    CHECK (source_id <> target_id),
  CONSTRAINT taxonomy_merge_proposals_distinct_actors_chk
    CHECK (
      decided_by_user_id IS NULL
      OR decided_by_user_id <> proposed_by_user_id
    ),
  CONSTRAINT taxonomy_merge_proposals_decision_chk
    CHECK (
      (state = 'pending' AND decided_by_user_id IS NULL AND decided_at IS NULL)
      OR (state <> 'pending' AND decided_by_user_id IS NOT NULL AND decided_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS taxonomy_merge_proposals_state_idx
  ON private_core.taxonomy_merge_proposals (state, created_at DESC);

CREATE INDEX IF NOT EXISTS taxonomy_merge_proposals_source_idx
  ON private_core.taxonomy_merge_proposals (kind, source_id);

-- 6. Hierarchy guards -------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_category_hierarchy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  parent_depth integer;
  has_cycle boolean;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION 'Category cannot be its own parent'
      USING ERRCODE = '23514';
  END IF;

  WITH RECURSIVE chain(id, parent_id, depth) AS (
    SELECT c.id, c.parent_id, 0
      FROM private_core.categories c
     WHERE c.id = NEW.parent_id
    UNION ALL
    SELECT c.id, c.parent_id, chain.depth + 1
      FROM private_core.categories c
      JOIN chain ON c.id = chain.parent_id
     WHERE chain.depth < 10
  )
  SELECT max(depth), bool_or(id = NEW.id)
    INTO parent_depth, has_cycle
    FROM chain;

  IF parent_depth IS NULL THEN
    RAISE EXCEPTION 'Category parent does not exist'
      USING ERRCODE = '23503';
  END IF;
  IF has_cycle THEN
    RAISE EXCEPTION 'Category hierarchy cycle rejected'
      USING ERRCODE = '23514';
  END IF;
  -- Root (depth 0) + at most two descendant levels (depth 1 and 2).
  IF parent_depth > 1 THEN
    RAISE EXCEPTION 'Category hierarchy depth exceeds root + 2 levels'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_category_hierarchy() FROM PUBLIC;

DROP TRIGGER IF EXISTS categories_hierarchy_trg ON private_core.categories;
CREATE TRIGGER categories_hierarchy_trg
  BEFORE INSERT OR UPDATE OF parent_id ON private_core.categories
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_category_hierarchy();

CREATE OR REPLACE FUNCTION private_core.enforce_region_hierarchy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  parent_depth integer;
  has_cycle boolean;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION 'Region cannot be its own parent'
      USING ERRCODE = '23514';
  END IF;

  WITH RECURSIVE chain(id, parent_id, depth) AS (
    SELECT r.id, r.parent_id, 0
      FROM private_core.regions r
     WHERE r.id = NEW.parent_id
    UNION ALL
    SELECT r.id, r.parent_id, chain.depth + 1
      FROM private_core.regions r
      JOIN chain ON r.id = chain.parent_id
     WHERE chain.depth < 10
  )
  SELECT max(depth), bool_or(id = NEW.id)
    INTO parent_depth, has_cycle
    FROM chain;

  IF parent_depth IS NULL THEN
    RAISE EXCEPTION 'Region parent does not exist'
      USING ERRCODE = '23503';
  END IF;
  IF has_cycle THEN
    RAISE EXCEPTION 'Region hierarchy cycle rejected'
      USING ERRCODE = '23514';
  END IF;
  -- Province > regency/city > district > village: four levels total.
  IF parent_depth > 2 THEN
    RAISE EXCEPTION 'Region hierarchy depth exceeds four levels'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_region_hierarchy() FROM PUBLIC;

DROP TRIGGER IF EXISTS regions_hierarchy_trg ON private_core.regions;
CREATE TRIGGER regions_hierarchy_trg
  BEFORE INSERT OR UPDATE OF parent_id ON private_core.regions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_region_hierarchy();

RESET ROLE;

-- 6. Runtime privileges -----------------------------------------------------
SET ROLE core_owner;

GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.categories,
  private_core.regions,
  private_core.tags,
  private_core.redirects,
  private_core.taxonomy_merge_proposals
TO cms_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  private_core.tag_aliases
TO cms_runtime;

REVOKE DELETE, TRUNCATE ON TABLE
  private_core.categories,
  private_core.regions,
  private_core.tags,
  private_core.redirects,
  private_core.taxonomy_merge_proposals
FROM cms_runtime;

-- Publication eligibility revalidation reads terms only; it never writes.
GRANT SELECT ON TABLE
  private_core.categories,
  private_core.regions,
  private_core.tags,
  private_core.tag_aliases,
  private_core.redirects,
  private_core.taxonomy_merge_proposals
TO worker_publisher;

REVOKE ALL ON TABLE
  private_core.categories,
  private_core.regions,
  private_core.tags,
  private_core.tag_aliases,
  private_core.redirects,
  private_core.taxonomy_merge_proposals
FROM PUBLIC;

RESET ROLE;
