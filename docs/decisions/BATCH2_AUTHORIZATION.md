# Batch 2 authorization — M05 Media + M06 Taxonomy

The project owner authorized M05 Media Management (MED-01–MED-05) and M06
Taxonomy & Regional Hierarchy (TAX-01–TAX-04) as one parallel development
batch on `feature/batch-02-content-ecosystem` from merged main
`349401e2c101ead60d840b214f51e366b0c20802` (M04 PR #12 merged; see
[M04 closeout](M04_CLOSEOUT.md) and milestones M05/M06).

Shared contract first (Batch 2-00): media/taxonomy identity, lifecycle,
revision-scoped references, v3-or-equivalent seal extension, eligibility
adapters, privileges, lock ordering, DTOs, centrally allocated migrations
(after 010). Only the orchestrator integrates shared migration registration
and shared article-service changes.

Constraints carry over: isolated synthetic fixtures + disposable S3Mock/DB;
Cloudflare R2 is intended production provider, not an authorized live
integration; no public activation before M07; no M07 implementation; no
production deployment, paid services, real client data, or automatic merge.
M07 onward requires separate authorization.
