# M03 security verification — Article Studio

Scope: ART-01–ART-05 on `feature/m03-article-studio`. D024, Single-Owner, M01 auth controls and M02 browser guardrails are preserved unchanged; this note records only M03-specific verification.

## Authorization and isolation

- Every article operation requires a live M01 session and passes post-lock `authorizeAction` with object scope `{ownerId, deskKey}`: Admin org sees all; Admin desk sees its desk; staff sees own or desk-scoped drafts; Owner sees metadata only (no draft content, no mutation). No permission union, no client-trusted IDs, no fabricated assignment (assigned/commercial scopes yield empty until M04 assignment exists). Denials produce durable `denied` audit rows; allowed mutations write atomic `allowed` audit in-transaction.
- Owner with explicitly assigned live grants still cannot reach article mutation (no `article.*` in the Owner grant set); Owner request paths return the generic unavailable page with no draft content.
- Database least privilege enforced by grants plus `BEFORE` triggers: immutable revisions/contributors/authors, same-article working-pointer scope, draft-only publication guard. `portal_reader`/`worker_*` isolation and append-only audit verified by negative SQL tests. No runtime DDL, no new superuser or security-definer routines.

## Content safety (SEC-05)

- Untrusted input is typed at the boundary (zod strict, bounded sizes), canonicalized server-side, and rendered only through the allowlisted renderer. `<script>`, `<img onerror>`, `javascript:` links and iframes submitted through the editor are dropped or rendered inert; verified live (preview DOM contains zero script/img nodes, no network fetch, malicious text displayed as text). `dangerouslySetInnerHTML` appears nowhere in CMS or renderer code. CSP (nonce, DENY framing, `no-store`) unchanged and re-verified.

## Network safety (SEC-09)

- The CMS performs no server-side fetching, link previews, or redirect traversal for article content. External links render as plain anchors (`rel="noopener noreferrer"`); validation accepts only `http(s)` URLs with hostnames after control-character screening. Verified by code inspection and by integration tests asserting no outbound behavior.

## No keyword censorship (SEC-17)

- Gambling/crime-report journalism in Indonesian/Bahasa validates, persists and renders identically to other news; `riskFlags` are free-form metadata, never blocklists. Verified by unit (valid gambling-report document), integration (save with `riskFlags: ["gambling-enforcement"]`) and no keyword-matching code anywhere in the path.

## Integrity and audit

- Per-revision SHA-256 over canonical JSON binds schema version and all approval-relevant content; comparison is constant-structure and Unicode-safe (Balinese/Indonesian text covered in tests). Hashes do not replace authorization or trusted storage; they prepare M04 exact-revision approval.
- Audit records actor, active grant, action (`article.create`, `article.revision.create`, denials), target and outcome only — never bodies, credentials, source identities or unsolicited local content. `no-store` on all article APIs; preview additionally carries `X-Robots-Tag: noindex, nofollow`.
- Autosave transmits full drafts over authenticated same-origin POST only; no localStorage/IndexedDB persistence; `beforeunload` guards dirty state; failed saves are explicitly labeled and retryable; stale-tab reloads revalidate the session server-side.

## Toolchain and supply chain

- Tiptap `@tiptap/*@3.35.1` exact, MIT, React 19 compatible, ≥7-day release age (repo `minimumReleaseAge` enforced), no advisories (`pnpm audit` clean apart from the pre-existing low). Editing surface uses only the allowlisted extension set; all other input is dropped by schema on paste and re-validated server-side.
- Editor runs client-side only after mount (`immediatelyRender: false`, no SSR hydration of untrusted content); ProseMirror whitespace handling enabled per vendor guidance.

## Residual risks and follow-ups

- Desk namespaces are free-form until M06 taxonomy; cross-desk typos fail closed (deny) but produce no registry suggestion.
- Attribution editing UI is read-only; API supports explicit author lists (contributor-membership enforced).
- Physical-device and screen-reader verification remain open, as do M04+ security gates (approval independence, publish transactions, media isolation, taxonomy binding).
- No new secrets, credentials, or network egress introduced; no production data involved.

## Accelerated closeout review (2026-12-10)

- Independent review found one blocking defect (NULL-profile author attribution at create), fixed in-cycle with regression coverage; all other areas passed.
- Residual hardening backlog (non-blocking): DB trigger asserting same-article `base_revision_id` (service already enforces); read-path post-lock session recheck; contributor-UUID redaction for non-privileged readers; credentialed-URL (`user:pass@`) rejection in link policy.
## M04-00 disposition addendum (Wave 0, branch feature/m04-editorial-workflow)

Actual disposition of the §Accelerated closeout backlog:

- DONE — DB trigger asserting same-article `base_revision_id` (004, carried from
  M03) and tightened by 005: base must be sealed, same-article, strictly earlier,
  exactly `revision_no - 1`; rev-1 ⟺ NULL base; working pointer sealed-only.
- DONE — credentialed-URL (`user:pass@`) rejection in the centralized link policy
  (`packages/domain/src/articles.ts`), covered by `m04-00-authz-resource` unit tests.
- DONE — `parseJsonBody` 1 MiB cap kept; raw-JSON depth (64) / node (50k) preflight
  added before recursive Zod (`packages/validation/src/resources.ts`), bounded
  field errors, byte-based size fallback in `apps/cms/src/lib/http.ts`.
- CARRIED OPEN (not closed, not downgraded) — read-path post-lock session
  revalidation and contributor-UUID redaction for non-privileged readers. Neither
  was in the Wave 0 contract; both enter Wave 1 verification (review/approval
  reads) and must not be labeled non-blocking on CI greenness alone.
