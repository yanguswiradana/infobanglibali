-- M08 (PORT-03 / PORT-04): Legal pages, public complaint intake (create-only), and private privacy requests.
-- Forward-only and additive: 001-022 are never rewritten.

SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.legal_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL CHECK (slug IN (
    'tentang-kami', 'redaksi', 'pedoman-media-siber', 'privasi',
    'syarat-ketentuan', 'hak-cipta', 'iklan', 'kontak'
  )),
  version integer NOT NULL CHECK (version >= 1),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  body_blocks jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'approved', 'published', 'withdrawn', 'rolled_back')),
  effective_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  published_at timestamptz,
  withdrawn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slug, version),
  CHECK (approved_by IS NULL OR approved_by <> created_by)
);

CREATE TABLE IF NOT EXISTS private_core.public_complaints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_code text NOT NULL UNIQUE,
  category text NOT NULL CHECK (category IN ('correction', 'hak_jawab', 'privacy', 'editorial', 'other')),
  target_article_id uuid,
  reporter_name text NOT NULL CHECK (length(trim(reporter_name)) BETWEEN 2 AND 120),
  reporter_contact text NOT NULL CHECK (length(trim(reporter_contact)) BETWEEN 3 AND 160),
  summary text NOT NULL CHECK (length(trim(summary)) BETWEEN 10 AND 2000),
  attachment_quarantine_key text CHECK (
    attachment_quarantine_key IS NULL OR attachment_quarantine_key ~ '^quarantine/[a-z0-9/_.-]{1,180}$'
  ),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'assigned', 'draft_response', 'resolved', 'archived')),
  assigned_to_user_id uuid,
  legal_hold boolean NOT NULL DEFAULT false,
  retention_until timestamptz,
  draft_response text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_code text NOT NULL UNIQUE,
  request_type text NOT NULL CHECK (request_type IN ('access', 'correction', 'erasure', 'restriction', 'objection')),
  subject_name text NOT NULL CHECK (length(trim(subject_name)) BETWEEN 2 AND 120),
  subject_contact text NOT NULL CHECK (length(trim(subject_contact)) BETWEEN 3 AND 160),
  details text NOT NULL CHECK (length(trim(details)) BETWEEN 10 AND 2000),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'assigned', 'in_review', 'approved', 'rejected', 'completed')),
  assigned_to_user_id uuid,
  legal_hold boolean NOT NULL DEFAULT false,
  retention_until timestamptz,
  resolution_note text,
  created_by_user_id uuid NOT NULL,
  handled_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Create-only public complaint intake function: no SELECT/LIST/UPDATE/DELETE exposed.
CREATE OR REPLACE FUNCTION private_core.submit_public_complaint(
  p_category text,
  p_target_article_id uuid,
  p_reporter_name text,
  p_reporter_contact text,
  p_summary text,
  p_attachment_key text DEFAULT NULL
)
RETURNS TABLE(reference_code text, received_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  v_ref text;
  v_now timestamptz := now();
BEGIN
  v_ref := 'CMP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
  INSERT INTO private_core.public_complaints (
    reference_code, category, target_article_id, reporter_name,
    reporter_contact, summary, attachment_quarantine_key, status,
    created_at, updated_at
  )
  VALUES (
    v_ref, p_category, p_target_article_id, trim(p_reporter_name),
    trim(p_reporter_contact), trim(p_summary), p_attachment_key, 'received',
    v_now, v_now
  );
  RETURN QUERY SELECT v_ref, v_now;
END;
$$;

REVOKE ALL ON TABLE private_core.legal_pages FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.legal_pages TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.legal_pages FROM cms_runtime;

REVOKE ALL ON TABLE private_core.public_complaints FROM PUBLIC;
GRANT SELECT, UPDATE ON TABLE private_core.public_complaints TO cms_runtime;
REVOKE INSERT, DELETE, TRUNCATE ON TABLE private_core.public_complaints FROM cms_runtime;

REVOKE ALL ON TABLE private_core.privacy_requests FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.privacy_requests TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.privacy_requests FROM cms_runtime;

REVOKE ALL ON FUNCTION private_core.submit_public_complaint(text, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private_core.submit_public_complaint(text, uuid, text, text, text, text) TO cms_runtime;

RESET ROLE;

SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.published_legal_pages (
  slug text PRIMARY KEY,
  page_id uuid NOT NULL,
  version integer NOT NULL,
  title text NOT NULL,
  body_blocks jsonb NOT NULL,
  effective_at timestamptz NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz
);

REVOKE ALL ON TABLE public_read.published_legal_pages FROM PUBLIC;
GRANT SELECT ON TABLE public_read.published_legal_pages TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE, DELETE ON TABLE public_read.published_legal_pages TO cms_runtime;

RESET ROLE;
