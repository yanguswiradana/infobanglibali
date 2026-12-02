# Requirement traceability
Canonical scope: consolidated PRD and feature specification; engineering contracts refine earlier planning. Stable requirement families map to milestone tasks, acceptance and security tests. All verification pending implementation.
| Requirement | Task/milestone | Acceptance evidence |
|---|---|---|
| WEB-01 home/curation/breaking | PUB-02–05, PORT-01 | published eligible only, fixed shell, expiry, rollback; SEC-05/11 |
| WEB-02 taxonomy/region/index | TAX-01–04, PORT-02, SEO-02 | hierarchy/redirect, canonical independent category; SEC-12 |
| WEB-03 article/author/corrections | ART-01–05, WF-06, PORT-02/04 | safe renderer, visible corrections, attribution; SEC-05/17 |
| WEB-04 search | SEO-01/02/04 | published-only, bounded filters, safe highlights; SEC-13 |
| WEB-05 SEO/legal | PORT-03/04, SEO-03 | protected pages, policy revisions, sitemap, privacy; SEC-03/11 |
| WEB-06 ads | ADS-01–04 | paid labels, approved domains and expiry; SEC-14 |
| WEB-07 multimedia/topic | MED-01–05 P0 embeds; REG-07 P1 | credits/allowlist/quarantine; SEC-08/09 |
| WEB-08 regional community | REG-01–06 P1; regional aggregation PORT-02 P0 | private reports, verification/expiry, no direct publishing |
| WEB-09 reader features | P2 deferred | privacy/abuse gate before development |
| CMS-01 studio | ART-01–05 | immutable revision, stale conflict, private preview |
| CMS-02 workflow | WF-01–06 | distinct approvals, embargo/freeze/idempotency; SEC-06/07 |
| CMS-03 media/taxonomy/home | MED/TAX/PUB | controlled upload, classification and layout |
| CMS-04 admin/ads/redirect | OPS-01–06, ADS/TAX | typed settings, no secrets, approved links; SEC-12/14/15 |
| CMS-05 role/auth/audit | AUTH-01–05 | MFA, switch scope, deny stale grants; SEC-01–04 |
| CMS-06 integrity | ART-05, WF-05, INT-01–04 | independent tamper alert/restore; SEC-16–18 |
| CMS-07 analytics/social | OPS-03–05 P0 basic/manual; advanced P1 | consent, aggregates, no automated posting |
| NFR-01 security | FND/AUTH/QA/INT | SEC-01–20 evidence, ASVS applicable mapping |
| NFR-02 accessibility/perf | PORT/SEO/QA | WCAG AA checks, CWV/search agreed load |
| NFR-03 recovery/ops | FND/OPS/QA/REL | isolated backup, tested restore and rollback |
Each PR lists task IDs, requirements, test IDs and evidence paths; update mappings when scope changes. Client approval and provider validation remain gates.