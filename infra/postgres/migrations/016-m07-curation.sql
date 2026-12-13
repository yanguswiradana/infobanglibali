-- M07 PUB-03 — curation queues and navigation entries (private writes).
--
-- Desk-scoped curation state and internal navigation entries. Redirects stay
-- one-hop and internal-only (IDs, never external URLs) — the taxonomy
-- one-hop rule applies here by the same trigger shape.
--
-- Forward-only and additive: 001–015 are never rewritten.
SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.curation_queues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  desk_scope_key text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('manual', 'automatic', 'hybrid')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (desk_scope_key, mode)
);

CREATE TABLE IF NOT EXISTS private_core.navigation_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid REFERENCES private_core.navigation_entries (id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('section', 'link', 'redirect')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  target_path text NOT NULL CHECK (target_path ~ '^/[a-z0-9/_.-]*$'),
  position integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  CHECK (kind <> 'redirect' OR parent_id IS NOT NULL)
);

CREATE OR REPLACE FUNCTION private_core.enforce_navigation_internal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF NEW.target_path ~ '^[a-zA-Z][a-zA-Z0-9+.-]*://' THEN
    RAISE EXCEPTION 'Navigation targets must be internal paths, never external URLs'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.id = NEW.parent_id THEN
    RAISE EXCEPTION 'A navigation entry cannot use itself as its parent'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_navigation_internal() FROM PUBLIC;

DROP TRIGGER IF EXISTS navigation_entries_internal_trg
  ON private_core.navigation_entries;
CREATE TRIGGER navigation_entries_internal_trg
  BEFORE INSERT OR UPDATE ON private_core.navigation_entries
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_navigation_internal();

GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.curation_queues,
  private_core.navigation_entries
TO cms_runtime;

REVOKE DELETE, TRUNCATE ON TABLE
  private_core.curation_queues,
  private_core.navigation_entries
FROM cms_runtime;

GRANT SELECT ON TABLE
  private_core.curation_queues,
  private_core.navigation_entries
TO worker_publisher;

REVOKE ALL ON TABLE
  private_core.curation_queues,
  private_core.navigation_entries
FROM PUBLIC;

RESET ROLE;
