-- M07 F01 — serve-time integrity incident log (narrow write for read-only roles).
--
-- The public read path (portal_reader / cms_runtime) must never hold write
-- privileges on projection relations, yet payload-only tamper has to leave
-- durable, redacted evidence. This is the single narrow exception: a
-- SECURITY DEFINER function owned by projection_owner that inserts ONLY
-- identifiers and digests (never content) into an append-only incident table.
-- Readers hold EXECUTE on the function and no privileges on the table.
--
-- Forward-only and additive: 001–018 are never rewritten.
SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.serve_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid,
  code text NOT NULL CHECK (length(code) BETWEEN 1 AND 64),
  expected_digest text,
  actual_digest text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public_read.report_serve_incident(
  p_article_id uuid,
  p_code text,
  p_expected_digest text,
  p_actual_digest text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public_read
AS $$
BEGIN
  -- Redacted by construction: identifiers and digests only, never content.
  IF p_code IS NULL OR length(p_code) = 0 OR length(p_code) > 64 THEN
    RAISE EXCEPTION 'Invalid serve incident code'
      USING ERRCODE = '23514';
  END IF;
  INSERT INTO public_read.serve_incidents
    (article_id, code, expected_digest, actual_digest)
  VALUES (p_article_id, p_code, p_expected_digest, p_actual_digest);
END;
$$;

REVOKE ALL ON FUNCTION public_read.report_serve_incident(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_read.report_serve_incident(uuid, text, text, text)
  TO portal_reader, cms_runtime;

-- No table privileges for reader roles: the function is the only writer.
-- Explicit REVOKE converges databases where an earlier revision granted more.
REVOKE ALL ON TABLE public_read.serve_incidents FROM PUBLIC;
REVOKE ALL ON TABLE public_read.serve_incidents FROM portal_reader, cms_runtime, worker_publisher;

RESET ROLE;
