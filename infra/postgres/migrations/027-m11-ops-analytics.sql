-- M11 (OPS-01 to OPS-06): Typed settings, branding presets, notifications, consent-gated analytics, and maintenance controls.
-- Forward-only and additive: 001-026 are never rewritten.

SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.system_settings (
  setting_key text PRIMARY KEY CHECK (setting_key IN (
    'site.title',
    'site.tagline',
    'branding.preset',
    'feature.search_suggest',
    'feature.ads_enabled',
    'feature.complaints_enabled',
    'maintenance.cms_readonly'
  )),
  value_json jsonb NOT NULL,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.staff_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_user_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('in_app', 'email')),
  event_type text NOT NULL CHECK (length(trim(event_type)) BETWEEN 1 AND 80),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE private_core.system_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.system_settings TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.system_settings FROM cms_runtime;

REVOKE ALL ON TABLE private_core.staff_notifications FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.staff_notifications TO cms_runtime, worker_notification;
REVOKE DELETE, TRUNCATE ON TABLE private_core.staff_notifications FROM cms_runtime, worker_notification;

RESET ROLE;

SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.public_site_config (
  config_key text PRIMARY KEY CHECK (config_key IN (
    'site.title',
    'site.tagline',
    'branding.preset',
    'feature.search_suggest',
    'feature.ads_enabled',
    'feature.complaints_enabled'
  )),
  value_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public_read.public_site_config FROM PUBLIC;
GRANT SELECT ON TABLE public_read.public_site_config TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE, DELETE ON TABLE public_read.public_site_config TO cms_runtime;

RESET ROLE;

SET ROLE analytics_owner;

CREATE TABLE IF NOT EXISTS analytics.page_view_aggregates (
  bucket_date date NOT NULL,
  path text NOT NULL CHECK (path ~ '^/[a-z0-9/_.-]*$'),
  views bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_date, path)
);

CREATE OR REPLACE FUNCTION analytics.record_consent_page_view(
  p_path text,
  p_has_consent boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics
AS $$
BEGIN
  IF p_has_consent IS DISTINCT FROM true THEN
    RETURN false;
  END IF;
  IF p_path IS NULL OR p_path !~ '^/[a-z0-9/_.-]*$' THEN
    RAISE EXCEPTION 'Invalid analytics path' USING ERRCODE = '23514';
  END IF;
  INSERT INTO analytics.page_view_aggregates (bucket_date, path, views)
  VALUES (current_date, p_path, 1)
  ON CONFLICT (bucket_date, path) DO UPDATE SET
    views = analytics.page_view_aggregates.views + 1;
  RETURN true;
END;
$$;

REVOKE ALL ON TABLE analytics.page_view_aggregates FROM PUBLIC;
GRANT SELECT ON TABLE analytics.page_view_aggregates TO cms_runtime;
REVOKE ALL ON FUNCTION analytics.record_consent_page_view(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.record_consent_page_view(text, boolean) TO analytics_ingest;

RESET ROLE;
