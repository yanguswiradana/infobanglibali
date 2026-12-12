-- M04 Lane C correction — revision-scoped approval uniqueness.
--
-- 007's UNIQUE (article_id, stage, approver_user_id) unintentionally prevented
-- the same Admin from approving a later revision of the same article. Approval
-- supersession is computed from exact revision binding, so uniqueness must be
-- scoped to the revision instead.
--
-- "One actor cannot satisfy more than one approval stage" is still enforced
-- per revision by the 007 approvals_guard_trg trigger, which checks
-- (article_id, revision_id, approver_user_id) before INSERT.
--
-- Forward-only and additive: 001–009 are never rewritten.
SET ROLE core_owner;

DROP INDEX IF EXISTS private_core.approvals_article_stage_approver_uq;

CREATE UNIQUE INDEX IF NOT EXISTS approvals_revision_stage_approver_uq
  ON private_core.approvals (article_id, revision_id, stage, approver_user_id);

RESET ROLE;
