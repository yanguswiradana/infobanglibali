# Operational Runbook (M14 / REL-03)

## 1. Maintenance Read-Only Mode (`OPS-06`)
- **Enable**: `PUT /api/v1/ops/settings` with `{ "key": "maintenance.cms_readonly", "value": true }` (Owner/Admin only).
- **Behavior**: CMS mutation endpoints enforcing `assertCmsWritable` return `503 CMS_MAINTENANCE_READONLY`. Public portal (`/api/v1/public/config`, `/api/v1/public/ads/[slotKey]`, articles) remains online.
- **Disable**: `PUT /api/v1/ops/settings` with `{ "key": "maintenance.cms_readonly", "value": false }`.

## 2. Integrity Alert Triage (`INT-01..04`)
- Monitor runs record results in `ops.monitor_runs` and emit alerts in `ops.integrity_alerts`.
- Owner/Admin acknowledges and records the restored revision via `POST /api/v1/ops/integrity/alerts/[id]/resolve`.

## 3. Session & Credential Incident Response (`SEC-04`)
- Revoke all active sessions for a compromised staff account via `POST /api/v1/users/[id]/sessions/revoke`.
- Verify `GET /api/v1/ops/health` returns `{ ok: true, cmsDb: "up", publicDb: "up" }` with no secret exposure.

## 4. Backup & Restore Drill (`QA-04`)
- Run `pg_dump -Fc` -> `pg_restore` into an isolated verification DB (`ibb_restore_drill`), validate schema/table counts, and drop the drill DB.
