-- M05 Lane A: scoped signed media upload intents, assets, durable jobs,
-- immutable variants and revision-scoped media references.
-- Additive only; never rewrites 001-010. Forward-only.
SET ROLE core_owner;

-- ---------------------------------------------------------------------------
-- Role: worker_media is provisioned by the deployment (001 locally). Never
-- create a passwordless LOGIN role from a migration; fail loudly when the
-- identity is missing so grants are not silently skipped.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worker_media'
  ) THEN
    RAISE EXCEPTION
      'worker_media role is missing; provision the dedicated login role before applying 011'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- media_assets
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  desk_scope_key text NOT NULL
    CHECK (desk_scope_key ~ '^desk:[a-z0-9-]+$'),
  kind text NOT NULL DEFAULT 'image'
    CHECK (kind IN ('image', 'video', 'audio', 'document')),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'quarantined', 'scanning', 'processing',
                     'ready', 'rejected', 'failed', 'archived')),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  mime_guessed text NOT NULL CHECK (mime_guessed ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$'),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  -- Server-generated, unpredictable quarantine object key. This is the verified
  -- private original until Lane B writes an immutable processed variant.
  quarantine_key text NOT NULL UNIQUE
    CHECK (length(quarantine_key) BETWEEN 8 AND 300),
  license text NOT NULL DEFAULT '' CHECK (length(license) <= 500),
  credit text NOT NULL DEFAULT '' CHECK (length(credit) <= 500),
  alt_text text NOT NULL DEFAULT '' CHECK (length(alt_text) <= 1000),
  caption text NOT NULL DEFAULT '' CHECK (length(caption) <= 2000),
  source_note text NOT NULL DEFAULT '' CHECK (length(source_note) <= 1000),
  retention text NOT NULL DEFAULT 'standard'
    CHECK (retention IN ('standard', 'long', 'legal_hold')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_assets_owner_idx
  ON private_core.media_assets (owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS media_assets_desk_idx
  ON private_core.media_assets (desk_scope_key, created_at DESC);
CREATE INDEX IF NOT EXISTS media_assets_state_idx
  ON private_core.media_assets (state, created_at DESC);

-- ---------------------------------------------------------------------------
-- media_upload_intents
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.media_upload_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE CHECK (length(key) BETWEEN 8 AND 300),
  kind text NOT NULL DEFAULT 'image'
    CHECK (kind IN ('image', 'video', 'audio', 'document')),
  expected_bytes bigint NOT NULL CHECK (expected_bytes > 0),
  expected_format text NOT NULL
    CHECK (expected_format IN ('jpeg', 'png', 'webp')),
  expected_checksum text NOT NULL CHECK (expected_checksum ~ '^[a-f0-9]{64}$'),
  owner_user_id uuid NOT NULL REFERENCES private_core.users(id) ON DELETE RESTRICT,
  desk_scope_key text NOT NULL
    CHECK (desk_scope_key ~ '^desk:[a-z0-9-]+$'),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'finalized', 'expired', 'cancelled')),
  -- Set exactly once when finalize succeeds; supports idempotent replay.
  asset_id uuid REFERENCES private_core.media_assets(id) ON DELETE RESTRICT,
  finalize_idempotency_key text
    CHECK (finalize_idempotency_key IS NULL
           OR length(finalize_idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_upload_intents_finalized_pair_chk
    CHECK (state <> 'finalized' OR (asset_id IS NOT NULL AND finalize_idempotency_key IS NOT NULL))
);

ALTER TABLE private_core.media_upload_intents
  DROP CONSTRAINT IF EXISTS media_upload_intents_expected_format_check;
ALTER TABLE private_core.media_upload_intents
  ADD CONSTRAINT media_upload_intents_expected_format_check
  CHECK (expected_format IN ('jpeg', 'png', 'webp'));

CREATE INDEX IF NOT EXISTS media_upload_intents_owner_state_idx
  ON private_core.media_upload_intents (owner_user_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS media_upload_intents_expiry_idx
  ON private_core.media_upload_intents (expires_at)
  WHERE state = 'open';

-- ---------------------------------------------------------------------------
-- media_processing_jobs (durable processing queue; lifecycle owned by Lane B)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.media_processing_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES private_core.media_assets(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'processing', 'ready', 'rejected', 'failed',
                     'cancelled')),
  lease_owner text,
  lease_expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  idempotency_key text NOT NULL UNIQUE
    CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_processing_jobs_lease_pair_chk
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

CREATE INDEX IF NOT EXISTS media_processing_jobs_claim_idx
  ON private_core.media_processing_jobs (state, created_at)
  WHERE state IN ('queued', 'processing');
-- Supports reclaiming rows whose processing lease expired (worker crash).
CREATE INDEX IF NOT EXISTS media_processing_jobs_reclaim_idx
  ON private_core.media_processing_jobs (lease_expires_at)
  WHERE state IN ('queued', 'processing');
CREATE INDEX IF NOT EXISTS media_processing_jobs_asset_idx
  ON private_core.media_processing_jobs (asset_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- media_variants (immutable derived objects; no overwrite, no client keys)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.media_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES private_core.media_assets(id) ON DELETE RESTRICT,
  -- Exact source asset version the derivative was produced from (Lane B).
  asset_version integer NOT NULL CHECK (asset_version >= 1),
  variant text NOT NULL DEFAULT 'processed'
    CHECK (variant IN ('processed', 'thumbnail', 'preview')),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  format text NOT NULL
    CHECK (format IN ('jpeg', 'png', 'webp')),
  mime text NOT NULL CHECK (mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$'),
  -- Worker writes the processed checksum with the bytes; NULL -> value once,
  -- then immutable (see trigger).
  checksum text CHECK (checksum IS NULL OR checksum ~ '^[a-f0-9]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  storage_key text NOT NULL UNIQUE CHECK (length(storage_key) BETWEEN 8 AND 300),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'ready', 'failed', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_variants_asset_version_unique
    UNIQUE (asset_id, asset_version, variant)
);

CREATE INDEX IF NOT EXISTS media_variants_asset_idx
  ON private_core.media_variants (asset_id, asset_version DESC);

-- ---------------------------------------------------------------------------
-- revision_media (revision-scoped exact asset/variant binding)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private_core.revision_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL
    REFERENCES private_core.article_revisions(id) ON DELETE RESTRICT,
  asset_id uuid NOT NULL REFERENCES private_core.media_assets(id) ON DELETE RESTRICT,
  variant_id uuid NOT NULL REFERENCES private_core.media_variants(id) ON DELETE RESTRICT,
  role text NOT NULL DEFAULT 'inline'
    CHECK (role IN ('inline', 'hero', 'gallery')),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revision_media_revision_asset_unique UNIQUE (revision_id, asset_id)
);

CREATE INDEX IF NOT EXISTS revision_media_asset_idx
  ON private_core.revision_media (asset_id);
CREATE INDEX IF NOT EXISTS revision_media_variant_idx
  ON private_core.revision_media (variant_id);

-- ---------------------------------------------------------------------------
-- Invariants: assets
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_media_asset_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Only the dedicated worker (or migration/test owner) may insert a row that
    -- is already past quarantine; the CMS creates pending rows only.
    IF NEW.state <> 'pending'
       AND current_user NOT IN ('worker_media', 'core_owner') THEN
      RAISE EXCEPTION 'Media assets must be inserted pending by non-workers'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.state = 'archived' THEN
      RAISE EXCEPTION 'A new media asset cannot start archived'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
       OR NEW.desk_scope_key IS DISTINCT FROM OLD.desk_scope_key
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.quarantine_key IS DISTINCT FROM OLD.quarantine_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Media asset identity and private key are immutable'
        USING ERRCODE = '23514';
    END IF;
    -- Lane B may replace the pre-scan checksum/size/mime with the processed
    -- values in the same UPDATE that sets state='ready'. Only the dedicated
    -- worker (or migration owner) may do so, and never after ready.
    IF NEW.checksum IS DISTINCT FROM OLD.checksum
       OR NEW.byte_size IS DISTINCT FROM OLD.byte_size
       OR NEW.mime_guessed IS DISTINCT FROM OLD.mime_guessed THEN
      IF current_user NOT IN ('worker_media', 'core_owner') THEN
        RAISE EXCEPTION 'Only the media worker may update verified bytes metadata'
          USING ERRCODE = '42501';
      END IF;
      IF OLD.state = 'ready' THEN
        RAISE EXCEPTION 'Ready media asset checksum/size/mime are immutable'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    -- Dimensions may be filled once (NULL -> value) but never reinterpreted.
    IF OLD.width IS NOT NULL AND NEW.width IS DISTINCT FROM OLD.width THEN
      RAISE EXCEPTION 'Media asset width is immutable once set'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.height IS NOT NULL AND NEW.height IS DISTINCT FROM OLD.height THEN
      RAISE EXCEPTION 'Media asset height is immutable once set'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'archived' AND NEW.state <> 'archived' THEN
      RAISE EXCEPTION 'Archived media asset is terminal'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'ready' AND OLD.state <> 'ready'
       AND current_user NOT IN ('worker_media', 'core_owner') THEN
      RAISE EXCEPTION 'Only the media worker may mark an asset ready'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.state = 'ready' AND NEW.state NOT IN ('ready', 'archived') THEN
      RAISE EXCEPTION 'Ready media asset cannot regress to %', NEW.state
        USING ERRCODE = '23514';
    END IF;
    IF NEW.version < OLD.version THEN
      RAISE EXCEPTION 'Media asset version cannot move backwards'
        USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_media_asset_invariants() FROM PUBLIC;
DROP TRIGGER IF EXISTS media_assets_invariants_trg ON private_core.media_assets;
CREATE TRIGGER media_assets_invariants_trg
  BEFORE INSERT OR UPDATE ON private_core.media_assets
  FOR EACH ROW EXECUTE FUNCTION private_core.enforce_media_asset_invariants();

-- ---------------------------------------------------------------------------
-- Invariants: upload intents (binding immutable; single-use finalize)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_media_upload_intent_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.key IS DISTINCT FROM OLD.key
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.expected_bytes IS DISTINCT FROM OLD.expected_bytes
       OR NEW.expected_format IS DISTINCT FROM OLD.expected_format
       OR NEW.expected_checksum IS DISTINCT FROM OLD.expected_checksum
       OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
       OR NEW.desk_scope_key IS DISTINCT FROM OLD.desk_scope_key
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Upload intent binding is immutable'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.state <> 'open' AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'Upload intent is no longer open'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.asset_id IS NOT NULL AND NEW.asset_id IS DISTINCT FROM OLD.asset_id THEN
      RAISE EXCEPTION 'Upload intent asset binding is immutable'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.finalize_idempotency_key IS NOT NULL
       AND NEW.finalize_idempotency_key IS DISTINCT FROM OLD.finalize_idempotency_key THEN
      RAISE EXCEPTION 'Upload intent finalize key is immutable'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_media_upload_intent_invariants() FROM PUBLIC;
DROP TRIGGER IF EXISTS media_upload_intents_invariants_trg
  ON private_core.media_upload_intents;
CREATE TRIGGER media_upload_intents_invariants_trg
  BEFORE UPDATE ON private_core.media_upload_intents
  FOR EACH ROW EXECUTE FUNCTION private_core.enforce_media_upload_intent_invariants();

-- ---------------------------------------------------------------------------
-- Invariants: variants (immutable after insert; no overwrite)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_media_variant_invariants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
       OR NEW.asset_version IS DISTINCT FROM OLD.asset_version
       OR NEW.variant IS DISTINCT FROM OLD.variant
       OR NEW.width IS DISTINCT FROM OLD.width
       OR NEW.height IS DISTINCT FROM OLD.height
       OR NEW.format IS DISTINCT FROM OLD.format
       OR NEW.mime IS DISTINCT FROM OLD.mime
       OR NEW.byte_size IS DISTINCT FROM OLD.byte_size
       OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Media variant binding is immutable'
        USING ERRCODE = '23514';
    END IF;
    -- Processed checksum is write-once: NULL -> value, then immutable.
    IF OLD.checksum IS NOT NULL
       AND NEW.checksum IS DISTINCT FROM OLD.checksum THEN
      RAISE EXCEPTION 'Media variant checksum is immutable once set'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'archived' AND NEW.state <> 'archived' THEN
      RAISE EXCEPTION 'Archived media variant is terminal'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_media_variant_invariants() FROM PUBLIC;
DROP TRIGGER IF EXISTS media_variants_invariants_trg ON private_core.media_variants;
CREATE TRIGGER media_variants_invariants_trg
  BEFORE UPDATE ON private_core.media_variants
  FOR EACH ROW EXECUTE FUNCTION private_core.enforce_media_variant_invariants();

-- ---------------------------------------------------------------------------
-- Invariants: revision_media (exact ready asset/variant; rights complete)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.enforce_revision_media_binding()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
DECLARE
  asset_state text;
  variant_asset uuid;
  variant_state text;
  has_rights boolean;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF EXISTS (
      SELECT 1 FROM private_core.article_revisions r
       WHERE r.id = NEW.revision_id AND r.sealed_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Revision media is frozen after revision sealing'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.revision_id IS DISTINCT FROM OLD.revision_id
       OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
       OR NEW.variant_id IS DISTINCT FROM OLD.variant_id
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.position IS DISTINCT FROM OLD.position
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Revision media binding is immutable'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT a.state,
         (length(btrim(a.license)) > 0
          AND length(btrim(a.credit)) > 0
          AND length(btrim(a.alt_text)) > 0)
    INTO asset_state, has_rights
    FROM private_core.media_assets a
   WHERE a.id = NEW.asset_id;

  IF asset_state IS NULL THEN
    RAISE EXCEPTION 'Revision media asset does not exist'
      USING ERRCODE = '23503';
  END IF;
  IF asset_state <> 'ready' THEN
    RAISE EXCEPTION 'Revision media asset is not ready'
      USING ERRCODE = '23514';
  END IF;
  IF NOT has_rights THEN
    RAISE EXCEPTION 'Revision media asset is missing license, credit or alt text'
      USING ERRCODE = '23514';
  END IF;

  SELECT v.asset_id, v.state INTO variant_asset, variant_state
    FROM private_core.media_variants v
   WHERE v.id = NEW.variant_id;

  IF variant_asset IS NULL THEN
    RAISE EXCEPTION 'Revision media variant does not exist'
      USING ERRCODE = '23503';
  END IF;
  IF variant_asset <> NEW.asset_id THEN
    RAISE EXCEPTION 'Revision media variant does not belong to the asset'
      USING ERRCODE = '23514';
  END IF;
  IF variant_state <> 'ready' THEN
    RAISE EXCEPTION 'Revision media variant is not ready'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_revision_media_binding() FROM PUBLIC;
DROP TRIGGER IF EXISTS revision_media_binding_trg ON private_core.revision_media;
CREATE TRIGGER revision_media_binding_trg
  BEFORE INSERT OR UPDATE ON private_core.revision_media
  FOR EACH ROW EXECUTE FUNCTION private_core.enforce_revision_media_binding();

-- Detaching media is allowed while the draft revision is unsealed; once the
-- revision is sealed, the exact media manifest is frozen (v3 seal binding).
CREATE OR REPLACE FUNCTION private_core.enforce_revision_media_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM private_core.article_revisions r
     WHERE r.id = OLD.revision_id AND r.sealed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Revision media cannot be detached after sealing'
      USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION private_core.enforce_revision_media_delete() FROM PUBLIC;
DROP TRIGGER IF EXISTS revision_media_delete_trg ON private_core.revision_media;
CREATE TRIGGER revision_media_delete_trg
  BEFORE DELETE ON private_core.revision_media
  FOR EACH ROW EXECUTE FUNCTION private_core.enforce_revision_media_delete();

-- ---------------------------------------------------------------------------
-- Invariants: job updated_at
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private_core.touch_media_job_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, private_core
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private_core.touch_media_job_updated_at() FROM PUBLIC;
DROP TRIGGER IF EXISTS media_processing_jobs_touch_trg ON private_core.media_processing_jobs;
CREATE TRIGGER media_processing_jobs_touch_trg
  BEFORE UPDATE ON private_core.media_processing_jobs
  FOR EACH ROW EXECUTE FUNCTION private_core.touch_media_job_updated_at();

-- ---------------------------------------------------------------------------
-- Privileges (least privilege; no DELETE on assets/variants/intents/jobs)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA private_core TO worker_media;

GRANT SELECT, INSERT, UPDATE ON TABLE
  private_core.media_assets,
  private_core.media_upload_intents
TO cms_runtime;
-- Variants are worker-written immutable derivatives; the CMS may only read.
GRANT SELECT ON TABLE private_core.media_variants TO cms_runtime;
REVOKE INSERT, UPDATE, DELETE ON TABLE private_core.media_variants FROM cms_runtime;
GRANT SELECT, INSERT ON TABLE private_core.media_processing_jobs TO cms_runtime;
GRANT SELECT, INSERT, DELETE ON TABLE private_core.revision_media TO cms_runtime;

REVOKE DELETE ON TABLE
  private_core.media_assets,
  private_core.media_upload_intents,
  private_core.media_variants,
  private_core.media_processing_jobs
FROM cms_runtime;
REVOKE ALL ON TABLE
  private_core.media_assets,
  private_core.media_upload_intents,
  private_core.media_processing_jobs,
  private_core.media_variants,
  private_core.revision_media
FROM PUBLIC;

-- worker_media: bounded job claim + processing writes + private reads only.
GRANT SELECT ON TABLE
  private_core.media_processing_jobs,
  private_core.media_assets,
  private_core.media_variants,
  private_core.media_upload_intents
TO worker_media;
GRANT INSERT, UPDATE ON TABLE
  private_core.media_assets,
  private_core.media_variants
TO worker_media;
GRANT UPDATE (
  state,
  lease_owner,
  lease_expires_at,
  attempt_count,
  last_error,
  updated_at
) ON private_core.media_processing_jobs TO worker_media;
REVOKE DELETE ON TABLE
  private_core.media_processing_jobs,
  private_core.media_assets,
  private_core.media_variants,
  private_core.media_upload_intents
FROM worker_media;

-- worker_publisher revalidates media eligibility at publish/schedule time and
-- must never write media. Read-only projection of the relevant rows.
GRANT USAGE ON SCHEMA private_core TO worker_publisher;
GRANT SELECT ON TABLE
  private_core.media_assets,
  private_core.media_variants,
  private_core.revision_media,
  private_core.media_upload_intents,
  private_core.media_processing_jobs
TO worker_publisher;

RESET ROLE;

-- Worker actions are audited through the SECURITY DEFINER audit function; the
-- worker writes no audit rows directly. Conditional on 002 having run.
SET ROLE audit_owner;
DO $$
BEGIN
  IF to_regclass('audit.audit_events') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA audit TO worker_media';
    EXECUTE 'GRANT EXECUTE ON FUNCTION audit.record_auth_event(uuid, uuid, text, text, text, text, text, text, jsonb) TO worker_media';
  END IF;
END;
$$;
RESET ROLE;

-- Integrity check before trailing RESET ROLE so direct-SQL appliers fail closed.
SET ROLE core_owner;
DO $$
BEGIN
  IF to_regclass('private_core.media_assets') IS NULL
     OR to_regclass('private_core.media_upload_intents') IS NULL
     OR to_regclass('private_core.media_processing_jobs') IS NULL
     OR to_regclass('private_core.media_variants') IS NULL
     OR to_regclass('private_core.revision_media') IS NULL THEN
    RAISE EXCEPTION 'M05 media migration incomplete: required tables missing'
      USING ERRCODE = '42P01';
  END IF;
END;
$$;
RESET ROLE;
