# Architecture decision records
Delegated recommendations, not verified vendor contracts.
| ADR | Decision | Tradeoff / alternative |
|---|---|---|
| 001 | Dual Next.js apps plus Node worker | NestJS/microservices deferred; lower operational complexity |
| 002 | PostgreSQL/Drizzle plus published projection | Extra projection work, strong private data boundary |
| 003 | Better Auth candidate plus scoped RBAC | Hosted identity if MFA/session spike fails |
| 004 | Typed Tiptap JSON safe renderer | Raw HTML/plugins rejected |
| 005 | R2 isolated quarantine and derivatives | Direct public uploads rejected |
| 006 | PostgreSQL FTS/trgm and durable jobs | External search/Redis only after benchmark |
| 007 | Revision-bound approvals | Single mutable state rejected |
| 008 | Fixed shell typed layout | Arbitrary visual code rejected |
| 009 | Direct ad sales first | External ad network deferred |
| 010 | Human-reviewed AI, disabled P0 | No automated publication |
Revisit only with evidence, alternatives, owner, cost/security impact and decision log. Verify supported versions/licenses in M00; no implementation here.