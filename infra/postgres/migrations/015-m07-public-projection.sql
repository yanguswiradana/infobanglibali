-- M07 PUB-01 — public projection relations (Batch 2 v3 lineage required).
--
-- `portal_reader` must have zero access to `private_core`/`ops`: the portal
-- reads EXCLUSIVELY from these `public_read` relations. Created by
-- projection_owner (the schema owner); runtime writes flow only through the
-- publish command transaction (cms_runtime / worker_publisher).
--
-- Forward-only and additive: 001–014 are never rewritten.
--
-- No cross-schema foreign keys by design: they would force shared TRUNCATE
-- privilege across the isolation boundary. Binding integrity is enforced by
-- the trigger guard below (same NOT FOUND / mismatch semantics as a FOREIGN
-- KEY, but owned entirely inside public_read).
SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.published_articles (
  article_id uuid PRIMARY KEY,
  revision_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  sealed_digest text NOT NULL CHECK (sealed_digest ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz
);

CREATE TABLE IF NOT EXISTS public_read.published_media (
  article_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  asset_version integer NOT NULL CHECK (asset_version >= 1),
  variant_checksum text NOT NULL CHECK (variant_checksum ~ '^[0-9a-f]{64}$'),
  license text NOT NULL CHECK (length(license) BETWEEN 1 AND 200),
  credit text NOT NULL CHECK (length(credit) BETWEEN 1 AND 200),
  alt_text text NOT NULL CHECK (length(alt_text) BETWEEN 1 AND 500),
  PRIMARY KEY (article_id, asset_id, variant_id)
);

CREATE TABLE IF NOT EXISTS public_read.homepage_sections (
  section_key text PRIMARY KEY
    CHECK (section_key ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  query_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  manual_picks jsonb NOT NULL DEFAULT '[]'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Projection write guard: only sealed v3 revisions with a matching live
-- digest may be projected. Direct SQL writes outside the service fail closed.
-- The guard binds the row to the live revision (v3 + digest + article) and
-- to a well-formed payload: digest and canonical bytes must be present and
-- the payload must carry the same sealed digest and revision as the row.
-- (Full byte equality with live rows is verified by the service, which alone
-- can recompute the canonical payload; the trigger keeps the binding tight.)
CREATE OR REPLACE FUNCTION public_read.enforce_published_revision_eligible()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public_read, private_core
AS $$
DECLARE
  -- Scalar bindings only: a %ROWTYPE reference would require USAGE on
  -- private_core at CREATE time, which projection_owner must never have.
  live_sealed_digest text;
  live_article_id uuid;
  live_integrity_version text;
  live_sealed_at timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT r.sealed_digest, r.article_id, r.integrity_version, r.sealed_at
    INTO live_sealed_digest, live_article_id, live_integrity_version, live_sealed_at
    FROM private_core.article_revisions r
   WHERE r.id = NEW.revision_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Published revision % does not exist', NEW.revision_id
      USING ERRCODE = '23503';
  END IF;
  IF live_integrity_version IS DISTINCT FROM 'v3'
     OR live_sealed_at IS NULL THEN
    RAISE EXCEPTION 'Only sealed v3 revisions may enter the public projection'
      USING ERRCODE = '23514';
  END IF;
  IF live_sealed_digest IS DISTINCT FROM NEW.sealed_digest
     OR live_article_id IS DISTINCT FROM NEW.article_id THEN
    RAISE EXCEPTION 'Projection binding must match the live sealed revision'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.payload_digest IS NULL
     OR NEW.payload_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Public projection requires a bound payload digest'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.payload IS NULL
     OR (NEW.payload->>'sealedDigest') IS DISTINCT FROM NEW.sealed_digest
     OR (NEW.payload->>'revision') IS DISTINCT FROM NEW.revision_id::text THEN
    RAISE EXCEPTION 'Public payload must carry the bound sealed digest and revision'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public_read.enforce_published_revision_eligible() FROM PUBLIC;

DROP TRIGGER IF EXISTS published_articles_eligible_trg
  ON public_read.published_articles;
CREATE TRIGGER published_articles_eligible_trg
  BEFORE INSERT OR UPDATE ON public_read.published_articles
  FOR EACH ROW
  EXECUTE FUNCTION public_read.enforce_published_revision_eligible();

-- Media bindings must reference live revision_media rows for the same
-- article with a matching variant checksum; orphans and foreign
-- asset/variant pairs are rejected.
CREATE OR REPLACE FUNCTION public_read.enforce_published_media_binding()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public_read, private_core
AS $$
DECLARE
  live_checksum text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT v.checksum INTO live_checksum
    FROM private_core.revision_media rm
    JOIN private_core.article_revisions r ON r.id = rm.revision_id
    JOIN private_core.media_variants v
      ON v.id = rm.variant_id AND v.asset_id = rm.asset_id
   WHERE r.article_id = NEW.article_id
     AND rm.asset_id = NEW.asset_id
     AND rm.variant_id = NEW.variant_id
   LIMIT 1;
  IF NOT FOUND OR live_checksum IS DISTINCT FROM NEW.variant_checksum THEN
    RAISE EXCEPTION 'Published media must match a live eligible revision binding'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public_read.enforce_published_media_binding() FROM PUBLIC;

DROP TRIGGER IF EXISTS published_media_binding_trg
  ON public_read.published_media;
CREATE TRIGGER published_media_binding_trg
  BEFORE INSERT OR UPDATE ON public_read.published_media
  FOR EACH ROW
  EXECUTE FUNCTION public_read.enforce_published_media_binding();

-- Least privilege: portal reads only; writes flow through the publish
-- command identities. No sequences to grant (uuid PKs, no serials).
GRANT SELECT ON TABLE
  public_read.published_articles,
  public_read.published_media,
  public_read.homepage_sections
TO portal_reader;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public_read.published_articles,
  public_read.published_media,
  public_read.homepage_sections
TO cms_runtime;

-- worker_publisher writes the scheduled-publish path only; purge and
-- withdrawal run under cms_runtime grants, so no DELETE here. The explicit
-- REVOKE converges databases where an earlier file revision briefly granted
-- it (GRANTS are cumulative; omitting the line would leave it behind).
GRANT SELECT, INSERT, UPDATE ON TABLE
  public_read.published_articles,
  public_read.published_media,
  public_read.homepage_sections
TO worker_publisher;
REVOKE DELETE ON TABLE
  public_read.published_articles,
  public_read.published_media,
  public_read.homepage_sections
FROM worker_publisher;

REVOKE ALL ON TABLE
  public_read.published_articles,
  public_read.published_media,
  public_read.homepage_sections
FROM PUBLIC;

RESET ROLE;
