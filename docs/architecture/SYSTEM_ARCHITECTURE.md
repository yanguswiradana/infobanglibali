# System architecture — engineering baseline
Status: proposed implementation contract; no code. Single client. Source: planning 09 and requirements. Portal and CMS separately deployed Next.js apps; worker separate Node runtime. pnpm workspace packages domain (pure policy), validation (schemas), db (server-only repositories), auth (session/authorization), content-renderer (safe components), ui, config, observability, test-utils. Portal must never import CMS auth/write repositories; enforce package exports/import lint and build dependency checks.
```mermaid
flowchart TD
 R[Readers] --> E[Cloudflare edge]
 S[Staff] --> E
 E --> P[Public portal]
 E --> C[CMS]
 C --> A[Auth and scoped DAL]
 A --> D[Domain services]
 D --> W[(Private PostgreSQL)]
 P --> V[(Published projection)]
 W --> V
 W --> J[Outbox and worker]
 J --> O[Private quarantine and processed R2]
 J --> B[Public approved media]
 J --> E
 I[Independent integrity monitor] --> P
 I --> L[Separate audit and alert sink]
```
Trust boundaries: public network, CMS authenticated origin, database roles, private object storage, worker, external adapters, independent monitor. Public reader DB role SELECT only on public schema; no private schema usage, inherited roles, function execution or write privileges; separate credentials for migration, CMS and each worker capability. Analytics ingest separate bounded endpoint/credential, never portal read credential. Public projection transactionally updated with publication pointer and outbox; canonical eligible state always enforced even if cache/index stale. Search indexes projection only. Private preview CMS-only, no-store, no public signed preview at MVP. Removal requires targeted cache purge with priority retry and verify; use short bounded TTL and bypass cache if urgent removal. No cache for staff or private data.
Publish: lock article, verify revision/approval/actor/policy/freeze and assets, update projection + publication event + audit/outbox in one transaction. Worker claims durable jobs with lease, fencing token, idempotency key, bounded exponential retries and dead letter. Consumers verify latest revision before effects; reconcile projection/search/cache. R2 public derivative promotion before DB activation, verify checksum; failed transaction leaves unreferenced objects for safe GC. Emergency revoke public asset access/purge where required; no private original exposure.
Environment: local disposable DB and storage emulator; staging separate credentials and synthetic data; prod isolated. No provider selected yet. ADR and dependency gate before implementation. Observability structured request IDs, scrub sensitive fields, queue latency, error rates and integrity checks. Targets p75 CWV, p95 search 300ms on agreed profile, uptime 99.9%, RPO/RTO conditional.
