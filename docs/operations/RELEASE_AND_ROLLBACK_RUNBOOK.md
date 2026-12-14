# Release and Rollback Runbook (M14 / REL-02)

## 1. Forward-Only Migration Chain
- Migrations `001` through `028` in `infra/postgres/migrations/` are strictly **forward-only** and applied under PostgreSQL advisory lock (`applyMigrationsToLatest`).
- Never edit or delete an already-applied migration in production; corrective changes must be authored as a new forward migration (`029+`).

## 2. Pre-Release Gate Checklist
1. Verify hosted CI acceptance gates pass on the exact release commit SHA.
2. Take a verified `pg_dump -Fc` snapshot before applying new migrations.
3. Verify `PORTAL_READER_DATABASE_URL` uses `portal_reader` (read-only on `public_read`) and never `cms_runtime` or `db_migrator`.

## 3. Incident Rollback Procedure
1. **Immediate Portal Protection**: Enable `maintenance.cms_readonly = true` via `PUT /api/v1/ops/settings` (blocks CMS mutations with `503 CMS_MAINTENANCE_READONLY` while keeping `public_read` portal serving `200`).
2. **Article / Layout Revision Rollback**: Restore the last approved immutable revision into `public_read` via `POST /api/v1/ops/integrity/alerts/[id]/resolve` or editorial withdrawal/re-publish workflow.
3. **Database Rollback (Last Resort)**: Restore the pre-release `pg_dump -Fc` snapshot into a clean database target, verify `tests/database-privileges.test.ts` parity, and switch traffic.
