# Documentation index — consolidated engineering baseline
Status: local scope and architecture accepted; M00 authorized for Codex, client sign-off pending; no implementation. Begin with [PRD](product/PRD.md), [feature inventory](requirements/FEATURE_SPECIFICATION.md), [decision log](decisions/DECISION_LOG.md), [master planning](planning/MASTER_INDEX.md), and [client reference](planning/CLIENT_REFERENCE.md). Original public portal and newsroom CMS requirements retained in requirements/public-portal and requirements/newsroom-cms.
## Engineering
- [System architecture](architecture/SYSTEM_ARCHITECTURE.md)
- [M00 authorization](decisions/M00_AUTHORIZATION.md), [audit remediation](development/AUDIT_REMEDIATION.md)
- [Database privileges](architecture/DATABASE_PRIVILEGES.md)
- [Database design](architecture/DATABASE_DESIGN.md), [ERD](architecture/ERD.md)
- [API contract](architecture/API_CONTRACT.md), [RBAC matrix](architecture/RBAC_MATRIX.md), [editorial state machine](architecture/EDITORIAL_STATE_MACHINE.md), [ADR](architecture/ADR.md)
- [Threat model](security/THREAT_MODEL.md), [security blueprint](security/SECURITY_BLUEPRINT.md), [content integrity](security/CONTENT_INTEGRITY.md), [incident response](security/INCIDENT_RESPONSE.md), [security tests](security/SECURITY_TEST_PLAN.md)
- [Design system](design/DESIGN_SYSTEM.md), [reference benchmark](design/REFERENCE_BENCHMARK.md), [wireframes](design/WIREFRAMES.md)
## Delivery
- [Development guide](development/DEVELOPMENT_GUIDE.md), [coding standards](development/CODING_STANDARDS.md), [testing](development/TESTING_STRATEGY.md), [Codex workflow](development/CODEX_WORKFLOW.md), [dependency validation](development/DEPENDENCY_VALIDATION.md)
- [Backlog](development/MASTER_BACKLOG.md), [traceability](development/REQUIREMENT_TRACEABILITY.md), [client open items](development/CLIENT_OPEN_ITEMS.md), [definition of done](development/DEFINITION_OF_DONE.md)
- [Roadmap](roadmap/ROADMAP.md), [progress](roadmap/PROGRESS.md), [M00 start gate](milestones/M00_FOUNDATION.md); milestone files M00–M14 under milestones/.
- [AGENTS](../AGENTS.md), [security policy](../SECURITY.md).
Only authorized M00 may start from the merged remediation baseline; later milestones require separate approval. Engineering contracts are design baselines; actual dependency selection, physical migrations and tests belong to implementation.