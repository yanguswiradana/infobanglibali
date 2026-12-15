-- Batch 4-00 (00-12): Breaking news server-clock expiry and audited rollback metadata.
-- Forward-only and additive: 001-019 are never rewritten.

SET ROLE core_owner;

ALTER TABLE private_core.publication_breaking
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE private_core.publication_breaking
  ADD COLUMN IF NOT EXISTS rolled_back_at timestamptz;
ALTER TABLE private_core.publication_breaking
  ADD COLUMN IF NOT EXISTS rolled_back_by uuid;
ALTER TABLE private_core.publication_breaking
  ADD COLUMN IF NOT EXISTS rollback_to_revision_id uuid;

RESET ROLE;
