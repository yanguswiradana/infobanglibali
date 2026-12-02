# Logical ERD
See DATABASE_DESIGN for attributes and invariants. Logical model, not generated SQL.
```mermaid
erDiagram
 USERS ||--o{ ROLE_GRANTS : receives
 USERS ||--o{ SESSIONS : opens
 ROLE_GRANTS ||--o{ SESSIONS : activates
 USERS ||--o| EDITORIAL_PROFILES : represents
 ARTICLES ||--o{ ARTICLE_REVISIONS : contains
 ARTICLE_REVISIONS ||--|| REVISION_WORKFLOW : tracks
 ARTICLE_REVISIONS ||--o{ REVISION_CONTRIBUTORS : records
 USERS ||--o{ REVISION_CONTRIBUTORS : contributes
 ARTICLE_REVISIONS ||--o{ REVISION_AUTHORS : credits
 EDITORIAL_PROFILES ||--o{ REVISION_AUTHORS : author
 ARTICLES ||--o{ ASSIGNMENTS : assigns
 ARTICLE_REVISIONS ||--o{ APPROVALS : binds
 USERS ||--o{ APPROVALS : authorizes
 ARTICLE_REVISIONS ||--o{ PUBLICATION_SCHEDULES : schedules
 ARTICLES ||--o{ PUBLICATION_EVENTS : records
 ARTICLE_REVISIONS ||--o{ REVISION_CATEGORIES : classifies
 CATEGORIES ||--o{ REVISION_CATEGORIES : contains
 ARTICLE_REVISIONS ||--o{ REVISION_REGIONS : locates
 REGIONS ||--o{ REVISION_REGIONS : contains
 ARTICLE_REVISIONS ||--o{ REVISION_TAGS : tags
 TAGS ||--o{ REVISION_TAGS : contains
 MEDIA_ASSETS ||--o{ MEDIA_VARIANTS : derives
 ARTICLE_REVISIONS ||--o{ REVISION_MEDIA : uses
 MEDIA_VARIANTS ||--o{ REVISION_MEDIA : references
 ARTICLES ||--o| PUBLIC_ARTICLES : projects
 ARTICLES ||--o{ CORRECTIONS : receives
 LAYOUTS ||--o{ LAYOUT_REVISIONS : versions
 POLICIES ||--o{ POLICY_REVISIONS : versions
 ADVERTISERS ||--o{ CAMPAIGNS : owns
 CAMPAIGNS ||--o{ CREATIVES : contains
 COMPLAINTS ||--o{ COMPLAINT_MESSAGES : records
 COMPLAINTS ||--o{ EVIDENCE : contains
 OUTBOX_EVENTS ||--o{ JOBS : dispatches
```
Working/published pointers on articles and active layout/policy pointers must reference revisions belonging to same aggregate. Categories/regions self-parent hierarchy restricted against loops; public projections are copies of eligible safe fields, not general views over private content. Audit/events preserve actor and revision identifiers; never cascade deletion of history.
