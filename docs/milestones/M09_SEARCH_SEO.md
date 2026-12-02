# M09 — Search and SEO
Status: NOT STARTED. P0. Owner: development team. Dependencies: M06/M08.
## Tasks
SEO-01 PostgreSQL FTS/trgm and Indonesian corpus; SEO-02 published-only search, bounded filters and index; SEO-03 canonical, structured data, OG and sitemaps; SEO-04 redirect validation, cache and performance benchmarks.
## Exit and acceptance
No draft results or metadata; safe highlights, parameterized queries, bounded pagination, no redirect cycles. Validate structured data and measure p95 search <=300ms on agreed load. SEC-12/13; no guaranteed Google News inclusion.
## Verification and handoff
Follow AGENTS.md, development guide, testing strategy and Definition of Done. Run relevant unit/integration/E2E tests, lint/typecheck/build, record actual commands/results and skipped checks. PR includes task IDs, changed files, risks, rollback and evidence; update progress only after review. Do not implement subsequent milestones or merge/deploy without authorization.