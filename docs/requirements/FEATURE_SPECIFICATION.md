# Consolidated feature inventory
P0 launch, P1 expansion, P2 deferred. Detailed user-approved public-portal and newsroom-cms files retained. Engineering contracts and traceability specify tests.
| ID | Scope | Priority | Acceptance |
|---|---|---|---|
| WEB-01 | Dynamic homepage, breaking, curation | P0 | Fixed shell, eligible published only, expiry |
| WEB-02 | Category, region, index | P0 | Stable URL, valid hierarchy, bounded pages |
| WEB-03 | Article, author, related, sharing, corrections | P0 | Safe renderer, credits and visible factual corrections |
| WEB-04 | Search/discovery | P0 | Published only, safe highlights, filters |
| WEB-05 | SEO, company/legal, complaints/privacy | P0 | Canonical, sitemap, approved policies, private cases |
| WEB-06 | Direct ads | P0 | Approved creative, expiry and paid labels |
| WEB-07 | Basic image/video embeds P0; gallery/topic/live P1 | P0/P1 | Credits, allowlisted embeds, safe media |
| WEB-08 | Regional aggregation P0; full profiles/events/UMKM/private reports/updates/encyclopedia P1 | P0/P1 | Verified source, private submission, expiry |
| WEB-09 | Reader accounts, bookmarks, newsletter, push, personalization | P2 | Privacy/abuse review first |
| CMS-01 | Studio, autosave, preview, revision | P0 | Conflict detection, private drafts |
| CMS-02 | Assignment, review, approval, scheduling | P0 | Exact revision, independent actor, embargo |
| CMS-03 | Media, taxonomy, homepage, nav | P0 | Quarantine, typed registry, safe rollback |
| CMS-04 | Ads/settings/SEO/redirects | P0 | Typed values, approval, no secrets or arbitrary code |
| CMS-05 | RBAC/MFA/session/audit | P0 | Three roles (`owner`/`admin`/`staff`), single-Owner invariant, Owner-only switch; fixed Admin/Staff; original actor |
| CMS-06 | Integrity guard and monitoring | P0 | Detect tamper, freeze, verified recovery |
| CMS-07 | Basic analytics/manual share P0; advanced/social automation P1 | P0/P1 | Privacy controls, no autonomous post |
| NFR-01 | Security | P0 | ASVS target and SEC-01–20 evidence |
| NFR-02 | Accessibility/performance | P0 | WCAG AA and agreed load targets |
| NFR-03 | Recovery/operations | P0 | Restore drill and rollback |
AI disabled by default; optional P1 human-reviewed assistance subject policy, P2 grounded assistant. No marketplace/public comments/self-hosted streaming at launch. See development/REQUIREMENT_TRACEABILITY.md and master backlog for task/test mapping. All acceptance tests pending.