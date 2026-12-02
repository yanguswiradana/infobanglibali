# Documentation index — consolidated engineering baseline
Status: local M00 foundation completed and merged via PR #6; product features not started, client sign-off pending. Begin with [PRD](product/PRD.md), [feature inventory](requirements/FEATURE_SPECIFICATION.md), [decision log](decisions/DECISION_LOG.md), [master planning](planning/MASTER_INDEX.md), and [client reference](planning/CLIENT_REFERENCE.md). Original public portal and newsroom CMS requirements retained in requirements/public-portal and requirements/newsroom-cms.
## Engineering
- [System architecture](architecture/SYSTEM_ARCHITECTURE.md)
- [M00 authorization](decisions/M00_AUTHORIZATION.md), [audit remediation](development/AUDIT_REMEDIATION.md)
- [Database privileges](architecture/DATABASE_PRIVILEGES.md)
- [Database design](architecture/DATABASE_DESIGN.md), [ERD](architecture/ERD.md)
- [API contract](architecture/API_CONTRACT.md), [RBAC matrix](architecture/RBAC_MATRIX.md), [editorial state machine](architecture/EDITORIAL_STATE_MACHINE.md), [ADR](architecture/ADR.md)
- [Threat model](security/THREAT_MODEL.md), [security blueprint](security/SECURITY_BLUEPRINT.md), [content integrity](security/CONTENT_INTEGRITY.md), [incident response](security/INCIDENT_RESPONSE.md), [security tests](security/SECURITY_TEST_PLAN.md)
- [Brand guideline](design/BRAND_GUIDELINE.md), [brand asset manifest](design/brand/ASSET_MANIFEST.md), [FE authorization](decisions/FE_PROTOTYPE_AUTHORIZATION.md), [frontend prototype plan](design/FRONTEND_PROTOTYPE_PLAN.md), [Codex frontend execution](design/prototype/CODEX_EXECUTION.md)
- [FE-00](design/prototype/FE-00_BRAND_FOUNDATION.md), [FE-01](design/prototype/FE-01_PUBLIC_PORTAL.md), [FE-02](design/prototype/FE-02_CMS_WORKSPACE.md), [FE-03](design/prototype/FE-03_ARTICLE_STUDIO.md), [FE-04](design/prototype/FE-04_DEMO_QA.md)
- [Design system](design/DESIGN_SYSTEM.md), [reference benchmark](design/REFERENCE_BENCHMARK.md), [wireframes](design/WIREFRAMES.md)
## Delivery
- [Development guide](development/DEVELOPMENT_GUIDE.md), [coding standards](development/CODING_STANDARDS.md), [testing](development/TESTING_STRATEGY.md), [Codex workflow](development/CODEX_WORKFLOW.md), [dependency validation](development/DEPENDENCY_VALIDATION.md)
- [Backlog](development/MASTER_BACKLOG.md), [traceability](development/REQUIREMENT_TRACEABILITY.md), [client open items](development/CLIENT_OPEN_ITEMS.md), [definition of done](development/DEFINITION_OF_DONE.md)
- [Roadmap](roadmap/ROADMAP.md), [progress](roadmap/PROGRESS.md), [M00 specification](milestones/M00_FOUNDATION.md), [M00 closeout](decisions/M00_CLOSEOUT.md); milestone files M00–M14 under milestones/.
- [AGENTS](../AGENTS.md), [security policy](../SECURITY.md).
M00 is complete; FE-00–FE-04 authorized for Codex after merged PR #7; M01–M14 require separate authorization. Engineering contracts are design baselines; actual dependency selection, physical migrations and tests belong to implementation.