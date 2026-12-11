-- M03 integrity hardening — DB-boundary ancestry and attribution-lineage gates.
-- Additive only; never rewrites 001, 002 or 003. Idempotent: every object is
-- created with CREATE OR REPLACE, so re-applying this file is a no-op.
--
-- Two gaps are closed here:
--   1. Attribution rows (revision_contributors / revision_authors) are
--      INSERT-only, but a direct insert could attach membership to a revision
--      that is no longer the newest revision of its article ("late membership
--      injection" into a finalized snapshot). Inserts are now allowed only
--      while the target revision is the maximum revision_no for its article.
--   2. article_revisions.base_revision_id is FK-bound to an existing revision
--      but not to the same article, so a revision could claim cross-article
--      lineage. Inserts/updates now require the base revision to belong to the
--      same article_id (NULL base stays allowed for revision 1).
--
-- Formulation choice for (1): the service (createArticle / saveRevision)
-- inserts the new revision row, then contributors/authors, and only afterwards
-- updates articles.working_revision_id in the same transaction. A trigger
-- keyed on the article's current working_revision_id would therefore reject
-- the supported create/save path. "Target revision is the max revision_no for
-- its article" is visible inside the creating transaction and is equivalent
-- for every service path (create => revision 1 is the only/max revision;
-- save => newly inserted revision_no is working.revision_no + 1, i.e. the
-- max), while still rejecting inserts into superseded revisions.
SET ROLE core_owner;

CREATE OR REPLACE FUNCTION private_core.enforce_revision_ancestry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  -- Every revision may only descend from a revision of the same article.
  -- Nested on TG_TABLE_NAME so NEW.base_revision_id is never resolved against
  -- attribution rows, which do not have that column.
  IF TG_TABLE_NAME = 'article_revisions' THEN
    IF TG_OP IN ('INSERT', 'UPDATE')
       AND NEW.base_revision_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
        FROM private_core.article_revisions base
        WHERE base.id = NEW.base_revision_id
          AND base.article_id = NEW.article_id
      ) THEN
        RAISE EXCEPTION 'Base revision must belong to the same article'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- Attribution is frozen with its revision: membership may only be written
  -- while the revision is still the newest revision of its article.
  IF TG_TABLE_NAME IN ('revision_contributors', 'revision_authors') THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT EXISTS (
        SELECT 1
        FROM private_core.article_revisions target
        WHERE target.id = NEW.revision_id
          AND target.revision_no = (
            SELECT max(newest.revision_no)
            FROM private_core.article_revisions newest
            WHERE newest.article_id = target.article_id
          )
      ) THEN
        RAISE EXCEPTION 'Attribution may only be added to the newest revision of an article'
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

CREATE OR REPLACE TRIGGER revision_contributors_newest_only_trg
  BEFORE INSERT ON private_core.revision_contributors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_revision_ancestry();

CREATE OR REPLACE TRIGGER revision_authors_newest_only_trg
  BEFORE INSERT ON private_core.revision_authors
  FOR EACH ROW
  EXECUTE FUNCTION private_core.enforce_revision_ancestry();

RESET ROLE;
