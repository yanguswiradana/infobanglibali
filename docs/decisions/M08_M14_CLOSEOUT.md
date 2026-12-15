# M08–M14 Consolidated Closeout (Batch 4–6)

- **PR**: `#17` (`https://github.com/yanguswiradana/infobanglibali/pull/17`)
- **Merged to `main`**: `708ef19ab211e5dee04865d0691dab054500f0f5` (`2026-12-15T04:03:17Z`)
- **Reviewed / Verified Head SHA**: `389d6a1c726b8d85f99b5fb80663b4751d82dbf6`
- **Base SHA**: `597b5c4fdc29345be21785657807f1bdb57f3188`

## Scope Merged
- **Batch 4-00 & M08 (`PORT-01..05`) & M09 (`SEO-01..04`)**: Public portal routes, legal/intake workflows (`privacy-requests`, `complaints`), author profiles & corrections, FTS/trigram search, sitemaps, JSON-LD.
- **M10 (`ADS-01..04`)**: Advertiser & campaign lifecycle, HTTPS destination enforcement, dual independent commercial/editorial approvals, `public_read.published_ad_slots`, and aggregate metrics (`analytics.record_ad_event`).
- **M11 (`OPS-01..06`)**: Allowlisted `private_core.system_settings` / `public_read.public_site_config`, CMS `maintenance.cms_readonly` write lock (`503 CMS_MAINTENANCE_READONLY`), RBAC-guarded `enqueueNotification`, consent-gated pageviews, and redacted `/api/v1/ops/health`.
- **M12 (`INT-01..04`)**: `ops.monitor_runs`, `ops.integrity_alerts`, anti-keyword-false-positive checks, and audited alert resolution (`POST /api/v1/ops/integrity/alerts/[id]/resolve`).
- **M13 (`QA-01..04`, `SEC-01..20`) & M14 (`REL-01..04` synthetic readiness)**: `/operasional` CMS workspace UI, `tests/b6-m13-qa-hardening.test.ts`, `tests/m07-e2e/m08-m13-browser.spec.ts`, ASVS mapping, local `pg_dump`/`pg_restore` drill, and operational/rollback runbooks.

## Hosted GitHub Actions Evidence (`389d6a1c726b8d85f99b5fb80663b4751d82dbf6`)
1. `M00 foundation` (`49454440351`): `success` (`3m4s`)
2. `M01 Auth and RBAC` (`49454440551`): `success` (`3m6s`)
3. `Batch 02 Media Taxonomy` (`49454440271`): `success` (`4m51s`)
4. `M03 Article Studio` (`49454440262`): `success` (`3m7s`)
5. `M04 Editorial Workflow` (`49454440270`): `success` (`4m2s`)
6. `Batch 07 Publication` (`49454440344`): `success` (`6m16s`)
7. `Frontend prototype` (`49454440269`): `success` (`2m13s`)

## Open Non-Technical / Production Gates
- `REL-01`: Client UAT, legal/privacy/advertising sign-off, and final master brand assets.
- `REL-04`: Production hosting/domain provisioning and explicit owner launch authorization.
