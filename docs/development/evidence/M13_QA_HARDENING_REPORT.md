# M13 QA & Security Hardening Report (QA-01..QA-04)

- **Branch / Merge**: `feature/batch-4-public-portal-search-seo` (`389d6a1c726b8d85f99b5fb80663b4751d82dbf6`) merged to `main` via PR #17 (`708ef19ab211e5dee04865d0691dab054500f0f5`).
- **Scope**: Local & hosted QA regressions, ASVS/SEC-01..20 verification, CMS `/operasional` UI, Playwright M07–M13 E2E & landmark/overflow audit, CMS maintenance read-only enforcement, and local PostgreSQL backup/restore drill.
- **Hosted CI**: **7/7 PASS** on `389d6a1c726b8d85f99b5fb80663b4751d82dbf6` (`49454440351`, `49454440551`, `49454440271`, `49454440262`, `49454440270`, `49454440344`, `49454440269`).

## Task Verification Summary

| Task | Scope | Outcome | Evidence |
| --- | --- | --- | --- |
| `QA-01` | Full regression suite + M10–M12 HTTP route wiring (`advertisers`, `pause`, `public/ads/.../events`, `public/analytics/pageview`, `ops/integrity/alerts/.../resolve`) + `maintenance.cms_readonly` lock | **PASS (local)** | `tests/b6-m13-qa-hardening.test.ts`, `tests/b5-m10m11m12.test.ts`, `pnpm test`, `pnpm test:m07` |
| `QA-02` | ASVS / `SEC-01..20` mapping, DB privilege isolation, Semgrep scan | **PASS (local)** | `docs/security/ASVS_SECURITY_TEST_PLAN.md`, `pnpm test:database`, Docker Semgrep (`p/default`) |
| `QA-03` | App builds (`@ibb/portal`, `@ibb/cms`, `@ibb/worker`), lint, typecheck, format | **PASS (local)** | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, app builds |
| `QA-04` | Local PostgreSQL backup (`pg_dump -Fc`) and restore (`pg_restore`) into `ibb_restore_drill` + cleanup | **PASS (local)** | Exit code `0` on `infobanglibali-m00-postgres-1` |

## Limitations & Open Gates
- Hosted GitHub Actions CI passed 7/7 on PR #17 (`389d6a1c726b8d85f99b5fb80663b4751d82dbf6`); `tests/b4-m08m09.test.ts`, `tests/b5-m10m11m12.test.ts`, `tests/b6-m13-qa-hardening.test.ts`, and `pg_dump`/`pg_restore` drill were verified locally.
- Production-like load testing and external penetration testing require a dedicated staging/production-equivalent environment and separate owner authorization.
