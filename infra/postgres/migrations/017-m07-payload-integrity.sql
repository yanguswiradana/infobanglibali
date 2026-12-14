-- M07 SEC-16 — canonical public payload binding (Amendment 3).
--
-- The payload digest binds the ACTUAL canonical public payload independently
-- of the revision digest: `sha256(canonicalJson(public-payload/1))`, stored at
-- publish and re-verified at schedule claim, publish execute, and projection
-- write. Payload-only tamper fails closed with durable incident evidence.
-- Layered forward-only on 015 (like 010 layered uniqueness on 007).
SET ROLE projection_owner;

ALTER TABLE public_read.published_articles
  ADD COLUMN IF NOT EXISTS payload_digest text;

ALTER TABLE public_read.published_articles
  ADD COLUMN IF NOT EXISTS payload_policy_version text;

-- Byte source of truth for the digest: jsonb key order is not preserved, so
-- the service stores the exact canonical bytes it hashed. Verification
-- re-hashes this column AND recomputes from live rows.
ALTER TABLE public_read.published_articles
  ADD COLUMN IF NOT EXISTS payload_canonical text;

ALTER TABLE public_read.published_articles
  DROP CONSTRAINT IF EXISTS published_articles_payload_shape_chk;

ALTER TABLE public_read.published_articles
  ADD CONSTRAINT published_articles_payload_shape_chk CHECK (
    payload_digest IS NULL
    OR payload_digest ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE public_read.published_articles
  DROP CONSTRAINT IF EXISTS published_articles_policy_shape_chk;

ALTER TABLE public_read.published_articles
  ADD CONSTRAINT published_articles_policy_shape_chk CHECK (
    payload_policy_version IS NULL
    OR length(payload_policy_version) BETWEEN 1 AND 64
  );

RESET ROLE;
