-- Batch 4-00 (00-02 / 00-04): Bounded redacted incident reporting & independent comparator manifest.
-- Forward-only and additive: 001-019 are never rewritten.

SET ROLE projection_owner;

ALTER TABLE public_read.serve_incidents
  ADD COLUMN IF NOT EXISTS detail_text text CHECK (detail_text IS NULL OR length(detail_text) <= 256);
ALTER TABLE public_read.serve_incidents
  ADD COLUMN IF NOT EXISTS reported_count integer NOT NULL DEFAULT 1;
ALTER TABLE public_read.serve_incidents
  ADD COLUMN IF NOT EXISTS last_reported_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public_read.report_serve_incident_bounded(
  p_article_id uuid,
  p_code text,
  p_expected_digest text,
  p_actual_digest text,
  p_detail text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public_read
AS $$
DECLARE
  v_existing_id uuid;
  v_recent_count integer;
  v_clean_detail text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[A-Z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'Invalid serve incident code'
      USING ERRCODE = '23514';
  END IF;

  IF p_detail IS NOT NULL THEN
    v_clean_detail := left(regexp_replace(p_detail, E'[\\r\\n\\t]+', ' ', 'g'), 256);
  END IF;

  -- Deduplicate identical incident tuples within a 60-second window.
  SELECT id INTO v_existing_id
  FROM public_read.serve_incidents
  WHERE article_id IS NOT DISTINCT FROM p_article_id
    AND code = p_code
    AND expected_digest IS NOT DISTINCT FROM p_expected_digest
    AND actual_digest IS NOT DISTINCT FROM p_actual_digest
    AND last_reported_at >= now() - interval '60 seconds'
  ORDER BY last_reported_at DESC
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    UPDATE public_read.serve_incidents
    SET reported_count = reported_count + 1,
        last_reported_at = now()
    WHERE id = v_existing_id;
    RETURN 'DEDUPLICATED';
  END IF;

  -- Per-minute volume cap (max 100 distinct new incidents per minute).
  SELECT count(*)::integer INTO v_recent_count
  FROM public_read.serve_incidents
  WHERE created_at >= now() - interval '60 seconds';

  IF v_recent_count >= 100 THEN
    RETURN 'RATE_LIMITED';
  END IF;

  INSERT INTO public_read.serve_incidents
    (article_id, code, expected_digest, actual_digest, detail_text)
  VALUES (p_article_id, p_code, p_expected_digest, p_actual_digest, v_clean_detail);

  RETURN 'RECORDED';
END;
$$;

REVOKE ALL ON FUNCTION public_read.report_serve_incident_bounded(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_read.report_serve_incident_bounded(uuid, text, text, text, text)
  TO portal_reader, cms_runtime;

REVOKE ALL ON TABLE public_read.serve_incidents FROM PUBLIC;
REVOKE ALL ON TABLE public_read.serve_incidents FROM portal_reader, cms_runtime, worker_publisher;

-- Independent comparator (integrity_reader) read-only access to public projection & serve incidents.
GRANT USAGE ON SCHEMA public_read TO integrity_reader;
GRANT SELECT ON TABLE public_read.published_articles, public_read.homepage_sections, public_read.serve_incidents
  TO integrity_reader;

RESET ROLE;

SET ROLE ops_owner;

CREATE TABLE IF NOT EXISTS ops.approved_render_manifests (
  section_key text PRIMARY KEY CHECK (length(trim(section_key)) BETWEEN 1 AND 64),
  version integer NOT NULL CHECK (version >= 1),
  navigation_digest text NOT NULL CHECK (navigation_digest ~ '^[0-9a-f]{64}$'),
  layout_digest text NOT NULL CHECK (layout_digest ~ '^[0-9a-f]{64}$'),
  manifest jsonb NOT NULL,
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE ops.approved_render_manifests FROM PUBLIC;
REVOKE ALL ON TABLE ops.approved_render_manifests FROM portal_reader, cms_runtime, worker_publisher;
GRANT USAGE ON SCHEMA ops TO integrity_reader;
GRANT SELECT ON TABLE ops.approved_render_manifests TO integrity_reader;

CREATE TABLE IF NOT EXISTS ops.comparator_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_url text NOT NULL CHECK (length(target_url) BETWEEN 1 AND 256),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_]{1,64}$'),
  expected_digest text,
  actual_digest text,
  detail text CHECK (detail IS NULL OR length(detail) <= 256),
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE ops.comparator_incidents FROM PUBLIC;
REVOKE ALL ON TABLE ops.comparator_incidents FROM portal_reader, cms_runtime, worker_publisher;
GRANT SELECT ON TABLE ops.comparator_incidents TO integrity_reader;

CREATE OR REPLACE FUNCTION ops.record_comparator_incident(
  p_target_url text,
  p_code text,
  p_expected_digest text,
  p_actual_digest text,
  p_detail text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ops
AS $$
DECLARE
  v_id uuid;
  v_clean_detail text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[A-Z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'Invalid comparator incident code'
      USING ERRCODE = '23514';
  END IF;
  IF p_target_url IS NULL OR length(p_target_url) = 0 OR length(p_target_url) > 256 THEN
    RAISE EXCEPTION 'Invalid comparator target_url'
      USING ERRCODE = '23514';
  END IF;
  IF p_detail IS NOT NULL THEN
    v_clean_detail := left(regexp_replace(p_detail, E'[\\r\\n\\t]+', ' ', 'g'), 256);
  END IF;

  INSERT INTO ops.comparator_incidents
    (target_url, code, expected_digest, actual_digest, detail)
  VALUES (p_target_url, p_code, p_expected_digest, p_actual_digest, v_clean_detail)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION ops.record_comparator_incident(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.record_comparator_incident(text, text, text, text, text) FROM portal_reader, cms_runtime, worker_publisher;
GRANT EXECUTE ON FUNCTION ops.record_comparator_incident(text, text, text, text, text) TO integrity_reader;

RESET ROLE;
