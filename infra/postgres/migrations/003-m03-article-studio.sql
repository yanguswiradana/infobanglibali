-- M03 Article Studio — immutable revision model, author/contributor tracking.
-- Additive only; never rewrites 001 or 002. M03 keeps every article in
-- `draft` state: publication columns exist but are locked NULL by CHECK.
SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.editorial_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid UNIQUE REFERENCES private_core.users(id) ON DELETE RESTRICT,
  public_name text NOT NULL,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  bio text NOT NULL DEFAULT '',
  position text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  owner_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  desk_scope_key text NOT NULL,
  working_revision_id uuid,
  published_revision_id uuid,
  publication_state text NOT NULL DEFAULT 'draft' CHECK (publication_state = 'draft'),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT articles_m03_no_publication_chk
    CHECK (published_revision_id IS NULL)
);

CREATE INDEX IF NOT EXISTS articles_owner_user_id_idx
  ON private_core.articles (owner_user_id);

CREATE TABLE IF NOT EXISTS private_core.article_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES private_core.articles(id) ON DELETE RESTRICT,
  revision_no bigint NOT NULL,
  base_revision_id uuid REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  schema_version text NOT NULL DEFAULT 'cms-blocks/1',
  content jsonb NOT NULL,
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  seo_title text NOT NULL DEFAULT '',
  seo_description text NOT NULL DEFAULT '',
  article_type text NOT NULL DEFAULT 'news' CHECK (article_type IN ('news', 'feature', 'opinion', 'interview', 'analysis')),
  risk_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  embargo_at timestamptz,
  content_hash text NOT NULL,
  creator_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT article_revisions_article_no_unique UNIQUE (article_id, revision_no)
);

CREATE INDEX IF NOT EXISTS article_revisions_article_time_idx
  ON private_core.article_revisions (article_id, revision_no DESC);

ALTER TABLE private_core.articles DROP CONSTRAINT IF EXISTS articles_working_revision_fk;

ALTER TABLE private_core.articles
  ADD CONSTRAINT articles_working_revision_fk
  FOREIGN KEY (working_revision_id)
  REFERENCES private_core.article_revisions(id)
  ON DELETE RESTRICT
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE IF NOT EXISTS private_core.revision_workflow (
  revision_id uuid PRIMARY KEY REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  review_state text NOT NULL DEFAULT 'draft' CHECK (review_state = 'draft'),
  version bigint NOT NULL DEFAULT 1,
  policy_version text NOT NULL DEFAULT 'm03-draft/1',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.revision_contributors (
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revision_contributors_revision_user_unique UNIQUE (revision_id, user_id)
);

CREATE INDEX IF NOT EXISTS revision_contributors_user_id_idx
  ON private_core.revision_contributors (user_id);

CREATE TABLE IF NOT EXISTS private_core.revision_authors (
  revision_id uuid NOT NULL REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  profile_id uuid NOT NULL REFERENCES private_core.editorial_profiles(id) ON DELETE RESTRICT,
  author_order integer NOT NULL CHECK (author_order >= 0),
  CONSTRAINT revision_authors_revision_profile_unique UNIQUE (revision_id, profile_id),
  CONSTRAINT revision_authors_revision_order_unique UNIQUE (revision_id, author_order)
);

CREATE OR REPLACE FUNCTION private_core.enforce_article_revision_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  -- Immutable snapshots and lineage: no UPDATE or DELETE through any path.
  IF TG_TABLE_NAME IN ('article_revisions', 'revision_contributors', 'revision_authors')
     AND TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Table % is immutable; changes require a new revision', TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;

  -- Revisions are bound to their article at creation and never move.
  IF TG_TABLE_NAME = 'article_revisions' AND TG_OP = 'UPDATE' THEN
    IF NEW.article_id IS DISTINCT FROM OLD.article_id THEN
      RAISE EXCEPTION 'Revision article binding is immutable'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- The working pointer must reference a revision of the same article.
  IF TG_TABLE_NAME = 'articles'
     AND TG_OP IN ('INSERT', 'UPDATE')
     AND NEW.working_revision_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private_core.article_revisions r
      WHERE r.id = NEW.working_revision_id
        AND r.article_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'Working revision must belong to the same article'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_article_revision_invariants() FROM PUBLIC;

CREATE OR REPLACE TRIGGER article_revisions_immutable_trg
  BEFORE UPDATE OR DELETE ON private_core.article_revisions
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_article_revision_invariants();

CREATE OR REPLACE TRIGGER revision_contributors_immutable_trg
  BEFORE UPDATE OR DELETE ON private_core.revision_contributors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_article_revision_invariants();

CREATE OR REPLACE TRIGGER revision_authors_immutable_trg
  BEFORE UPDATE OR DELETE ON private_core.revision_authors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_article_revision_invariants();

CREATE OR REPLACE TRIGGER articles_revision_scope_trg
  BEFORE INSERT OR UPDATE OF working_revision_id ON private_core.articles
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_article_revision_invariants();

RESET ROLE;

SET ROLE core_owner;
GRANT USAGE ON SCHEMA private_core TO cms_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.articles,
  private_core.revision_workflow,
  private_core.editorial_profiles
TO cms_runtime;
GRANT SELECT, INSERT ON TABLE
  private_core.article_revisions,
  private_core.revision_contributors,
  private_core.revision_authors
TO cms_runtime;
REVOKE UPDATE, DELETE ON TABLE
  private_core.article_revisions,
  private_core.revision_contributors,
  private_core.revision_authors
FROM cms_runtime;
REVOKE DELETE ON TABLE
  private_core.articles,
  private_core.revision_workflow,
  private_core.editorial_profiles
FROM cms_runtime;
REVOKE ALL ON TABLE
  private_core.articles,
  private_core.article_revisions,
  private_core.revision_workflow,
  private_core.revision_contributors,
  private_core.revision_authors,
  private_core.editorial_profiles
FROM PUBLIC;
RESET ROLE;
