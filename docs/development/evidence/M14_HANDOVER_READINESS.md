# M14 Deployment & Handover Readiness (REL-01..REL-04)

- **Status**: LOCAL SYNTHETIC READINESS COMPLETE — **NO PRODUCTION DEPLOYMENT AUTHORIZED**.

## Checklist
- **`REL-01` UAT, Legal, & Brand Readiness**:
  - Public portal, search, legal pages, privacy requests, complaints, and ad disclosure (`Bersponsor`) verified synthetically across Batch 4 (`M08–M09`), Batch 5 (`M10–M12`), and Batch 6 (`M13`).
  - Final client UAT, legal counsel review, and brand sign-off remain **PENDING CLIENT APPROVAL**.
- **`REL-02` Release, Migrations, & Rollback**:
  - Forward-only migration chain `001..028` verified against PostgreSQL 17.
  - See [RELEASE_AND_ROLLBACK_RUNBOOK.md](file:///C:/Workspaces/project/infobanglibali-batch4/docs/operations/RELEASE_AND_ROLLBACK_RUNBOOK.md).
- **`REL-03` Training, Runbooks, & Operational Ownership**:
  - Operational runbook documented in [OPERATIONAL_RUNBOOK.md](file:///C:/Workspaces/project/infobanglibali-batch4/docs/operations/OPERATIONAL_RUNBOOK.md).
  - Named production on-call roster and client training session remain **PENDING OWNER ASSIGNMENT**.
- **`REL-04` Explicit Launch Authorization**:
  - **BLOCKED**: Requires (1) hosted GitHub Actions CI green on consolidated PR, (2) staging backup/restore & load sign-off, and (3) explicit written owner launch authorization.
