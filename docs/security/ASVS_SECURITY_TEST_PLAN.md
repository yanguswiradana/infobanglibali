# ASVS Security Test Plan & SEC-01..20 Mapping (M13 / QA-02)

Status: LOCAL SYNTHETIC VERIFICATION COMPLETE (pending hosted CI validation).

## Security Control & Test Mapping

| Control / Requirement | Implemented Enforcement | Automated Test Evidence |
| --- | --- | --- |
| `SEC-01..04` Auth, MFA, Session Revocation, Single Active Grant | `packages/auth/src/service.ts`, `workflow-assignments.ts` (`revalidateWorkflowGrant`), `authzEpoch` check, `POST /api/v1/users/[id]/sessions/revoke` | `tests/m01-auth-rbac.test.ts`, `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-05..08` Server-Side Default-Deny RBAC & Object Scope | `authorizeAction`, `assertCommercialAccess`, `owner`/`admin` checks on settings, notifications (`enqueueNotification`), and integrity resolve | `tests/m01-auth-rbac.test.ts`, `tests/b5-m10m11m12.test.ts`, `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-09..11` No Self-Approval & Immutable Approved Revisions | DB `CHECK` constraints (`026-m10-advertising.sql`, `010+`), service-layer creator/approver separation | `tests/b5-m10m11m12.test.ts`, `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-12..14` Portal DB Read-Only Projection Isolation | Separate `portal_reader` role (`SELECT` on `public_read` only); `analytics_ingest` narrow `EXECUTE` only; `integrity_reader` isolated | `tests/database-privileges.test.ts` (13/13), `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-15..17` Safe Links, No Arbitrary HTML/JS/CSS, Quarantine | `assertSafeHttpsDestination` (`https://` only, blocks `<script` / `javascript:`), `MEDIA_REF_RE`, typed blocks, branding preset allowlist | `tests/b5-m10m11m12.test.ts`, `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-18..19` Consent-Gated Analytics & Redacted Health/Audit | `analytics.record_consent_page_view` (returns `false` when `hasConsent = false`), `getRedactedIntegrationHealth`, `recordWorkflowAudit` | `tests/b5-m10m11m12.test.ts`, `tests/b6-m13-qa-hardening.test.ts` |
| `SEC-20` Static Analysis, Maintenance Lock, Backup/Restore | Docker Semgrep (`p/default`), `assertCmsWritable` (`maintenance.cms_readonly`), local `pg_dump` / `pg_restore` drill | Local Semgrep (0 findings), `tests/b6-m13-qa-hardening.test.ts`, `M13_QA_HARDENING_REPORT.md` |
