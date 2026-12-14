-- Batch 4-00 (00-01 / 00-10): Independent layout approval & activation binding.
-- Forward-only and additive: 001-019 are never rewritten.

SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.layout_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section_key text NOT NULL CHECK (length(trim(section_key)) BETWEEN 1 AND 64),
  section_version integer NOT NULL CHECK (section_version >= 1),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  query_spec jsonb NOT NULL,
  manual_picks jsonb NOT NULL,
  navigation_digest text NOT NULL CHECK (navigation_digest ~ '^[0-9a-f]{64}$'),
  layout_digest text NOT NULL CHECK (layout_digest ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('draft', 'approved', 'activated', 'superseded', 'revoked')),
  requested_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  activated_by uuid,
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR approved_by <> requested_by)
);

CREATE INDEX IF NOT EXISTS layout_approvals_section_ver_idx
  ON private_core.layout_approvals (section_key, section_version);

REVOKE ALL ON TABLE private_core.layout_approvals FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE private_core.layout_approvals TO cms_runtime;
REVOKE DELETE, TRUNCATE ON TABLE private_core.layout_approvals FROM cms_runtime;
GRANT SELECT ON TABLE private_core.layout_approvals TO worker_publisher;

RESET ROLE;
