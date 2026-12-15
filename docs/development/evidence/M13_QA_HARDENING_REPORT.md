# M13 QA & Security Hardening Report (QA-01..QA-04)

- **Branch**: `feature/m13-m14-qa-hardening-handover`
- **Scope**: Local synthetic QA regressions, ASVS/SEC-01..20 verification, CMS maintenance read-only enforcement, and local PostgreSQL backup/restore drill.
- **Hosted CI**: **NOT RUN** (0 hosted GitHub Actions minutes used).

## Task Verification Summary

| Task | Scope | Outcome | Evidence |
| --- | --- | --- | --- |
| `QA-01` | Full regression suite + M10–M12 HTTP route wiring (`advertisers`, `pause`, `public/ads/.../events`, `public/analytics/pageview`, `ops/integrity/alerts/.../resolve`) + `maintenance.cms_readonly` lock | **PASS (local)** | `tests/b6-m13-qa-hardening.test.ts`, `tests/b5-m10m11m12.test.ts`, `pnpm test`, `pnpm test:m07` |
| `QA-02` | ASVS / `SEC-01..20` mapping, DB privilege isolation, Semgrep scan | **PASS (local)** | `docs/security/ASVS_SECURITY_TEST_PLAN.md`, `pnpm test:database`, Docker Semgrep (`p/default`) |
| `QA-03` | App builds (`@ibb/portal`, `@ibb/cms`, `@ibb/worker`), lint, typecheck, format | **PASS (local)** | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, app builds |
| `QA-04` | Local PostgreSQL backup (`pg_dump -Fc`) and restore (`pg_restore`) into `ibb_restore_drill` + cleanup | **PASS (local)** | Exit code `0` on `infobanglibali-m00-postgres-1` |

## Limitations & Open Gates
- Hosted GitHub Actions CI (`ci:full`) has not run on Batch 4/5/6 branches due to exhausted GitHub Actions quota.
- Production-like load testing and external penetration testing require a dedicated staging/production-equivalent environment and separate owner authorization.
