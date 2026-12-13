-- M07 PUB-04/PUB-05 — protected preview grants and breaking/rollback journal.
--
-- Preview grants are single-exchange short-lived tokens (hash only, never the
-- token in clear) bound to one revision; revoked on withdraw or supersede.
-- The breaking journal records urgent supersessions with purge receipts.
--
-- Forward-only and additive: 001–017 are never rewritten.
SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.preview_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions (id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_by_user_id uuid NOT NULL
    REFERENCES private_core.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  -- PUB-04 bound: grants are short-lived (≤15 minutes). The service also
  -- clamps TTL 1..15 minutes; this CHECK is the defense-in-depth floor so a
  -- direct write can never mint a long-lived preview token.
  CHECK (expires_at <= created_at + interval '15 minutes')
);

CREATE TABLE IF NOT EXISTS private_core.publication_breaking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL
    REFERENCES private_core.articles (id) ON DELETE RESTRICT,
  supersedes_revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions (id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  purged_at timestamptz,
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.preview_grants,
  private_core.publication_breaking
TO cms_runtime;

REVOKE DELETE, TRUNCATE ON TABLE
  private_core.preview_grants,
  private_core.publication_breaking
FROM cms_runtime;

GRANT SELECT ON TABLE
  private_core.preview_grants,
  private_core.publication_breaking
TO worker_publisher;

REVOKE ALL ON TABLE
  private_core.preview_grants,
  private_core.publication_breaking
FROM PUBLIC;

RESET ROLE;
