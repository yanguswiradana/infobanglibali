-- M08 (PORT-02 / PORT-04): Public author profiles (independent of login state) & public correction/hak jawab notes.
-- Forward-only and additive: 001-023 are never rewritten.

SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.public_author_profiles (
  slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 120),
  role_title text NOT NULL CHECK (length(trim(role_title)) BETWEEN 1 AND 120),
  bio text NOT NULL DEFAULT '' CHECK (length(bio) <= 1000),
  is_active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public_read.public_correction_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  note_kind text NOT NULL DEFAULT 'correction' CHECK (note_kind IN ('correction', 'hak_jawab')),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 5 AND 2000),
  approved_by uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS public_correction_notes_article_idx
  ON public_read.public_correction_notes (article_id, published_at DESC);

REVOKE ALL ON TABLE public_read.public_author_profiles FROM PUBLIC;
GRANT SELECT ON TABLE public_read.public_author_profiles TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE ON TABLE public_read.public_author_profiles TO cms_runtime;

REVOKE ALL ON TABLE public_read.public_correction_notes FROM PUBLIC;
GRANT SELECT ON TABLE public_read.public_correction_notes TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT ON TABLE public_read.public_correction_notes TO cms_runtime;

RESET ROLE;
