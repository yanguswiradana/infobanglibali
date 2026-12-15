-- M10 (ADS-01 to ADS-04): Advertiser/campaign registry, dual independent approvals, reserved slots, and aggregate metrics.
-- Forward-only and additive: 001-025 are never rewritten.

SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.ad_advertisers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  contact_info text NOT NULL CHECK (length(trim(contact_info)) BETWEEN 3 AND 160),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.ad_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id uuid NOT NULL REFERENCES private_core.ad_advertisers(id),
  slot_key text NOT NULL CHECK (slot_key IN ('header-banner', 'sidebar-top', 'in-article', 'footer-banner')),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 140),
  destination_url text NOT NULL CHECK (destination_url ~ '^https://[a-zA-Z0-9.-]+'),
  media_ref text NOT NULL CHECK (media_ref ~ '^variants/[a-z0-9/_.-]{1,180}$'),
  disclosure_label text NOT NULL DEFAULT 'Bersponsor' CHECK (length(trim(disclosure_label)) BETWEEN 2 AND 40),
  revision_no integer NOT NULL DEFAULT 1 CHECK (revision_no >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'active', 'paused', 'expired', 'rejected')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  commercial_approved_by uuid,
  commercial_approved_at timestamptz,
  editorial_approved_by uuid,
  editorial_approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (commercial_approved_by IS NULL OR commercial_approved_by <> created_by),
  CHECK (editorial_approved_by IS NULL OR editorial_approved_by <> created_by),
  CHECK (commercial_approved_by IS NULL OR editorial_approved_by IS NULL OR commercial_approved_by <> editorial_approved_by)
);

REVOKE ALL ON TABLE private_core.ad_advertisers FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.ad_advertisers TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.ad_advertisers FROM cms_runtime;

REVOKE ALL ON TABLE private_core.ad_campaigns FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.ad_campaigns TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.ad_campaigns FROM cms_runtime;

RESET ROLE;

SET ROLE projection_owner;

CREATE TABLE IF NOT EXISTS public_read.published_ad_slots (
  slot_key text PRIMARY KEY CHECK (slot_key IN ('header-banner', 'sidebar-top', 'in-article', 'footer-banner')),
  campaign_id uuid NOT NULL,
  title text NOT NULL,
  destination_url text NOT NULL CHECK (destination_url ~ '^https://'),
  media_ref text NOT NULL,
  disclosure_label text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  is_paused boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public_read.published_ad_slots FROM PUBLIC;
GRANT SELECT ON TABLE public_read.published_ad_slots TO portal_reader, cms_runtime, integrity_reader;
GRANT INSERT, UPDATE, DELETE ON TABLE public_read.published_ad_slots TO cms_runtime;

RESET ROLE;

SET ROLE analytics_owner;

CREATE TABLE IF NOT EXISTS analytics.ad_aggregate_metrics (
  campaign_id uuid PRIMARY KEY,
  impressions bigint NOT NULL DEFAULT 0,
  clicks bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION analytics.record_ad_event(
  p_campaign_id uuid,
  p_event_kind text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics
AS $$
BEGIN
  IF p_event_kind NOT IN ('impression', 'click') THEN
    RAISE EXCEPTION 'Invalid ad event kind' USING ERRCODE = '23514';
  END IF;
  INSERT INTO analytics.ad_aggregate_metrics (campaign_id, impressions, clicks, updated_at)
  VALUES (
    p_campaign_id,
    CASE WHEN p_event_kind = 'impression' THEN 1 ELSE 0 END,
    CASE WHEN p_event_kind = 'click' THEN 1 ELSE 0 END,
    now()
  )
  ON CONFLICT (campaign_id) DO UPDATE SET
    impressions = analytics.ad_aggregate_metrics.impressions + CASE WHEN p_event_kind = 'impression' THEN 1 ELSE 0 END,
    clicks = analytics.ad_aggregate_metrics.clicks + CASE WHEN p_event_kind = 'click' THEN 1 ELSE 0 END,
    updated_at = now();
END;
$$;

GRANT USAGE ON SCHEMA analytics TO cms_runtime;
REVOKE ALL ON TABLE analytics.ad_aggregate_metrics FROM PUBLIC;
GRANT SELECT ON TABLE analytics.ad_aggregate_metrics TO cms_runtime;
REVOKE ALL ON FUNCTION analytics.record_ad_event(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.record_ad_event(uuid, text) TO analytics_ingest;

RESET ROLE;
