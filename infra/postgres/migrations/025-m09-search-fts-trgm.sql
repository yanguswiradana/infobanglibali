-- M09 (SEO-01 to SEO-04): Projection-only search index (Indonesian FTS + optional pg_trgm) and validated internal redirects.
-- Forward-only and additive: 001-024 are never rewritten.

SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.search_articles_index (
  article_id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  title text NOT NULL,
  summary text NOT NULL,
  body_text text NOT NULL,
  category_slug text NOT NULL,
  region_slug text,
  tag_slugs text[] NOT NULL DEFAULT '{}',
  published_at timestamptz NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('indonesian', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('indonesian', coalesce(summary, '')), 'B') ||
    setweight(to_tsvector('indonesian', coalesce(body_text, '')), 'C')
  ) STORED,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS search_articles_tsv_gin_idx
  ON public_read.search_articles_index USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS search_articles_pub_idx
  ON public_read.search_articles_index (published_at DESC, article_id DESC);

CREATE TABLE IF NOT EXISTS public_read.public_redirects (
  from_path text PRIMARY KEY CHECK (from_path ~ '^/[a-z0-9/_.-]*$'),
  to_path text NOT NULL CHECK (to_path ~ '^/[a-z0-9/_.-]*$' AND from_path <> to_path),
  status_code integer NOT NULL DEFAULT 301 CHECK (status_code IN (301, 308)),
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public_read.search_articles_index FROM PUBLIC;
GRANT SELECT ON TABLE public_read.search_articles_index TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE, DELETE ON TABLE public_read.search_articles_index TO cms_runtime, worker_publisher;

REVOKE ALL ON TABLE public_read.public_redirects FROM PUBLIC;
GRANT SELECT ON TABLE public_read.public_redirects TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE, DELETE ON TABLE public_read.public_redirects TO cms_runtime;

RESET ROLE;
