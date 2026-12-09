# Consolidated decision log
Date 2026-12-02. Status U = explicit project-user direction/approval, D = delegated recommendation, C = client confirmation pending. M00 completed; product implementation pending.
| ID | Decision | Status |
|---|---|---|
| D001 | Single client, not SaaS | U/C |
| D002 | Private GitHub, documentation first | U |
| D003 | Next.js full-stack, no NestJS by default | D |
| D004 | pnpm monorepo, separate portal/CMS + worker | D |
| D005 | PostgreSQL/Drizzle/Better Auth/Zod/Tiptap/Sharp/R2/FTS candidates | D; version spike |
| D006 | Authorized upper role switch; lower fixed | U/C |
| D007 | Security-first anti-judol | U |
| D008 | Kabar Bali Terkini stakeholder reference; brand guideline received, final asset rights/approval pending | U/C |
| D009 | Custom CMS | D |
| D010 | No reader accounts/comments at launch | D |
| D011 | Hybrid homepage, balanced article, regional taxonomy, hybrid search, regional hub, transparency | U/C; PR #1 |
| D012 | Adaptive workspace, block editor, hybrid DAM, structured taxonomy, controlled builder, regional ecosystem, governance center, secure admin | U/C; PR #2 |
| D013 | Risk-based independent approvals, separate publication/revision state | D/C |
| D014 | Direct ads first; basic analytics P0; advanced P1 | D/C |
| D015 | Regional aggregation P0; full regional modules/basic encyclopedia P1; advanced assistant P2 | D/C |
| D016 | Human-reviewed AI only; disabled P0 | D/C |
| D017 | Independent published projection and integrity monitor | D |
| D018 | Engineering baseline with M00–M14 gates; no implementation now | U/D |
| D019 | Local scope and architecture accepted; M00 authorized for Codex only after audit-remediation merge; no paid services or production | U; 2026-12-02 |
| D020 | M00 local foundation accepted and merged via PR #6; no product features or production readiness claim | U; 2026-12-02 |
| D021 | Prepare isolated FE-00–FE-04 stakeholder prototype using supplied brand guideline and synthetic data; no M01 | U/D; 2026-12-02 |
| D022 | FE-00–FE-04 authorized for Codex after PR #7 merges; demo PNG verified, licensed font binaries to validate; no product/production implementation | U; 2026-12-02 |
| D023 | PR #8 (`FE-00`–`FE-04` isolated demo) independently reviewed (`PASS WITH NOTES`) and merged to `main` (`5bec9d7eda3b61d0893fc2223011f50851db5c39`); M01 (`AUTH-01`–`AUTH-05`, `SEC-01`–`SEC-04`) authorized for local implementation on `feature/m01-auth-rbac`; no production deployment or paid activation | U; 2026-12-08 |
| D024 | M01-RA Production RBAC Alignment approved: strictly 3 production roles (`owner`, `admin`, `staff`), single-Owner invariant (1 Owner account only), Owner-only explicit role switching (`owner`, `admin`, `staff` when explicitly granted), fixed `admin` and `staff` accounts, single-Owner + distinct eligible Admin confirmation governance, controlled out-of-band initial Owner bootstrap and first-Admin initial provisioning ceremony; supersedes 6-role (`chief`/`editor`/`reporter`/`marketing`) and dual-Owner assumptions in D006 and pre-RA M01 drafts | U; 2026-12-09 |

Technical alternatives in architecture/ADR.md. Change log entries require date, actor, rationale, affected requirements, security/cost impact and approval if material. Client sign-off not inferred from project-user acceptance.
See M00_AUTHORIZATION.md for scope and restrictions.
