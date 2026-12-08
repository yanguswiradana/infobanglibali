SET ROLE core_owner;

CREATE TABLE IF NOT EXISTS private_core.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  two_factor_enabled boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  account_tier text NOT NULL CHECK (account_tier IN ('owner', 'admin', 'chief', 'editor', 'reporter', 'marketing')),
  switch_eligible boolean NOT NULL DEFAULT false,
  home_grant_id uuid,
  authz_epoch bigint NOT NULL DEFAULT 1,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS private_core.role_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'chief', 'editor', 'reporter', 'marketing')),
  scope_type text NOT NULL CHECK (scope_type IN ('org', 'desk', 'own', 'commercial', 'technical', 'assigned')),
  scope_key text NOT NULL,
  granted_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  revoked_by_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS role_grants_active_unique_idx
  ON private_core.role_grants (user_id, role, scope_key)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS role_grants_user_id_idx
  ON private_core.role_grants (user_id);

CREATE TABLE IF NOT EXISTS private_core.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  token text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL DEFAULT (now() + interval '12 hours'),
  ip_address text,
  user_agent text,
  active_grant_id uuid REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  authz_epoch bigint NOT NULL DEFAULT 1,
  mfa_verified_at timestamptz,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sessions_user_id_idx
  ON private_core.sessions (user_id);

ALTER TABLE private_core.sessions
  ADD COLUMN IF NOT EXISTS absolute_expires_at timestamptz NOT NULL DEFAULT (now() + interval '12 hours');

CREATE TABLE IF NOT EXISTS private_core.auth_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_accounts_user_id_idx
  ON private_core.auth_accounts (user_id);

CREATE TABLE IF NOT EXISTS private_core.auth_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_verifications_identifier_idx
  ON private_core.auth_verifications (identifier);

CREATE TABLE IF NOT EXISTS private_core.auth_two_factors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  secret text NOT NULL,
  backup_codes text NOT NULL,
  user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  verified boolean NOT NULL DEFAULT true,
  failed_verification_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz
);

CREATE INDEX IF NOT EXISTS auth_two_factors_user_id_idx
  ON private_core.auth_two_factors (user_id);

CREATE TABLE IF NOT EXISTS private_core.auth_rate_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE,
  count integer NOT NULL,
  last_request bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS private_core.user_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  invited_by_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  account_tier text NOT NULL CHECK (account_tier IN ('owner', 'admin', 'chief', 'editor', 'reporter', 'marketing')),
  switch_eligible boolean NOT NULL DEFAULT false,
  proposed_grants jsonb NOT NULL,
  home_grant_index integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  accepted_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_invitations_email_idx
  ON private_core.user_invitations (email);

CREATE TABLE IF NOT EXISTS private_core.authorization_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  change_kind text NOT NULL CHECK (change_kind IN ('grant_set', 'account_policy')),
  target_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  requester_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  requester_grant_id uuid NOT NULL REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  approver_user_id uuid REFERENCES private_core.users(id) ON DELETE RESTRICT,
  approver_grant_id uuid REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  proposed_tier text CHECK (proposed_tier IS NULL OR proposed_tier IN ('owner', 'admin', 'chief', 'editor', 'reporter', 'marketing')),
  proposed_switch_eligible boolean,
  proposed_home_grant_id uuid REFERENCES private_core.role_grants(id) ON DELETE RESTRICT,
  proposed_grants jsonb,
  proposal_hash text NOT NULL,
  expected_user_version bigint NOT NULL,
  expected_authz_epoch bigint NOT NULL,
  decision text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  reason text NOT NULL,
  decision_reason text,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS authorization_changes_target_idx
  ON private_core.authorization_changes (target_user_id, decision);

RESET ROLE;

SET ROLE audit_owner;

CREATE TABLE IF NOT EXISTS audit.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid,
  actor_active_grant_id uuid,
  actor_active_role text,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
  trace_id text NOT NULL,
  redacted_diff jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_events_target_time_idx
  ON audit.audit_events (target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_events_created_at_idx
  ON audit.audit_events (created_at DESC);

CREATE OR REPLACE FUNCTION audit.record_auth_event(
  p_actor_user_id uuid,
  p_actor_active_grant_id uuid,
  p_actor_active_role text,
  p_action text,
  p_target_type text,
  p_target_id text,
  p_outcome text,
  p_trace_id text,
  p_redacted_diff jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, audit
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO audit.audit_events (
    actor_user_id,
    actor_active_grant_id,
    actor_active_role,
    action,
    target_type,
    target_id,
    outcome,
    trace_id,
    redacted_diff
  ) VALUES (
    p_actor_user_id,
    p_actor_active_grant_id,
    p_actor_active_role,
    p_action,
    p_target_type,
    p_target_id,
    p_outcome,
    p_trace_id,
    COALESCE(p_redacted_diff, '{}'::jsonb)
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION audit.record_auth_event(uuid, uuid, text, text, text, text, text, text, jsonb) FROM PUBLIC;

RESET ROLE;

SET ROLE core_owner;
GRANT USAGE ON SCHEMA private_core TO cms_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  private_core.users,
  private_core.role_grants,
  private_core.sessions,
  private_core.auth_accounts,
  private_core.auth_verifications,
  private_core.auth_two_factors,
  private_core.auth_rate_limits,
  private_core.user_invitations,
  private_core.authorization_changes
TO cms_runtime;
REVOKE ALL ON TABLE
  private_core.users,
  private_core.role_grants,
  private_core.sessions,
  private_core.auth_accounts,
  private_core.auth_verifications,
  private_core.auth_two_factors,
  private_core.auth_rate_limits,
  private_core.user_invitations,
  private_core.authorization_changes
FROM PUBLIC;
RESET ROLE;

SET ROLE audit_owner;
GRANT USAGE ON SCHEMA audit TO cms_runtime;
GRANT SELECT ON TABLE audit.audit_events TO cms_runtime;
GRANT INSERT ON TABLE audit.audit_events TO audit_writer;
GRANT EXECUTE ON FUNCTION audit.record_auth_event(uuid, uuid, text, text, text, text, text, text, jsonb) TO cms_runtime;
REVOKE ALL ON TABLE audit.audit_events FROM PUBLIC;
RESET ROLE;
