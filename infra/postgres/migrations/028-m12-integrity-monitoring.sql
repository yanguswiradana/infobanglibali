-- M12 (INT-01 to INT-04): Independent external monitor runs, redacted integrity alerts, and recovery tracking.
-- Forward-only and additive: 001-027 are never rewritten.

SET ROLE ops_owner;

CREATE TABLE IF NOT EXISTS ops.monitor_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz NOT NULL DEFAULT now(),
  targets_checked integer NOT NULL CHECK (targets_checked >= 0),
  mismatches_found integer NOT NULL CHECK (mismatches_found >= 0),
  detection_latency_ms integer NOT NULL CHECK (detection_latency_ms >= 0),
  false_positives integer NOT NULL DEFAULT 0 CHECK (false_positives >= 0),
  status text NOT NULL CHECK (status IN ('ok', 'alert', 'error')),
  evidence_summary jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS ops.integrity_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES ops.monitor_runs(id),
  target_url text NOT NULL CHECK (length(target_url) BETWEEN 1 AND 256),
  severity text NOT NULL CHECK (severity IN ('high', 'critical')),
  diff_category text NOT NULL CHECK (diff_category ~ '^[A-Z0-9_]{1,64}$'),
  evidence_pointer text NOT NULL CHECK (length(evidence_pointer) BETWEEN 1 AND 256),
  acknowledged_by uuid,
  acknowledged_at timestamptz,
  restored_revision_id uuid,
  restored_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ops.record_monitor_run(
  p_targets_checked integer,
  p_mismatches_found integer,
  p_detection_latency_ms integer,
  p_false_positives integer,
  p_status text,
  p_evidence_summary jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ops
AS $$
DECLARE
  v_run_id uuid;
BEGIN
  INSERT INTO ops.monitor_runs (
    targets_checked, mismatches_found, detection_latency_ms,
    false_positives, status, evidence_summary
  )
  VALUES (
    p_targets_checked, p_mismatches_found, p_detection_latency_ms,
    p_false_positives, p_status, coalesce(p_evidence_summary, '{}'::jsonb)
  )
  RETURNING id INTO v_run_id;
  RETURN v_run_id;
END;
$$;

CREATE OR REPLACE FUNCTION ops.emit_integrity_alert(
  p_run_id uuid,
  p_target_url text,
  p_severity text,
  p_diff_category text,
  p_evidence_pointer text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ops
AS $$
DECLARE
  v_alert_id uuid;
BEGIN
  INSERT INTO ops.integrity_alerts (
    run_id, target_url, severity, diff_category, evidence_pointer
  )
  VALUES (
    p_run_id, left(p_target_url, 256), p_severity, p_diff_category, left(p_evidence_pointer, 256)
  )
  RETURNING id INTO v_alert_id;
  RETURN v_alert_id;
END;
$$;

CREATE OR REPLACE FUNCTION ops.resolve_integrity_alert(
  p_alert_id uuid,
  p_actor_user_id uuid,
  p_restored_revision_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ops
AS $$
BEGIN
  UPDATE ops.integrity_alerts
     SET acknowledged_by = p_actor_user_id,
         acknowledged_at = coalesce(acknowledged_at, now()),
         restored_revision_id = p_restored_revision_id,
         restored_at = now()
   WHERE id = p_alert_id;
END;
$$;

GRANT USAGE ON SCHEMA ops TO cms_runtime;
REVOKE ALL ON TABLE ops.monitor_runs FROM PUBLIC, portal_reader, cms_runtime;
GRANT SELECT ON TABLE ops.monitor_runs TO integrity_reader;

REVOKE ALL ON TABLE ops.integrity_alerts FROM PUBLIC, portal_reader;
GRANT SELECT ON TABLE ops.integrity_alerts TO integrity_reader, cms_runtime;

REVOKE ALL ON FUNCTION ops.record_monitor_run(integer, integer, integer, integer, text, jsonb) FROM PUBLIC, portal_reader, cms_runtime;
GRANT EXECUTE ON FUNCTION ops.record_monitor_run(integer, integer, integer, integer, text, jsonb) TO integrity_reader;

REVOKE ALL ON FUNCTION ops.emit_integrity_alert(uuid, text, text, text, text) FROM PUBLIC, portal_reader, cms_runtime;
GRANT EXECUTE ON FUNCTION ops.emit_integrity_alert(uuid, text, text, text, text) TO integrity_reader;

REVOKE ALL ON FUNCTION ops.resolve_integrity_alert(uuid, uuid, uuid) FROM PUBLIC, portal_reader, integrity_reader;
GRANT EXECUTE ON FUNCTION ops.resolve_integrity_alert(uuid, uuid, uuid) TO cms_runtime;

RESET ROLE;
