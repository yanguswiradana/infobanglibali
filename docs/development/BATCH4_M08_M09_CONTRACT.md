# Batch 4 M08 & M09 Shared Contract & Benchmark Profile

- **Prerequisite**: Batch 4-00 (`00-00`–`00-14`) signed off on `5c91082948f526cad0fe271548a280c0e71339ff`.
- **Scope**: Local synthetic implementation of **M08 (`PORT-01`–`PORT-05`)** and **M09 (`SEO-01`–`SEO-04`)** on `feature/batch-4-public-portal-search-seo`. No production deployment, no live R2, no external tracking, no paid services, no M10+ features.

---

## 1. `PORT-04` Public Complaint Intake & Private Privacy-Request Contracts

### A. Public Complaint Intake (`POST /api/v1/complaints`)
- **Capability isolation**: Runs through a dedicated `createPublicComplaintIntake` command calling `private_core.submit_public_complaint(...)` (`SECURITY DEFINER`, `core_owner`). Zero `SELECT`, `LIST`, `UPDATE`, `DELETE`, or `private_core` table enumeration is exposed to the intake caller or `portal_reader`.
- **Bounds & rate limits**:
  - Payload max `16 KiB` JSON; `summary` `10..2000` chars; `reporterName` `2..120` chars; `reporterContact` `3..160` chars; `category` allowlist `('correction','hak_jawab','privacy','editorial','other')`.
  - Attachment references (`attachmentQuarantineKey`) must match `^quarantine/[a-z0-9/_.-]{1,180}$` (never `originals/` or `variants/`).
  - Fixed-window rate cap: max `10` submissions per `60s` per client key (returns `429 RATE_LIMITED`).
- **Acknowledgement**: Returns `201 { referenceCode, receivedAt }` only (no case state, no internal IDs beyond opaque reference).

### B. Private Complaint & Privacy-Request Handling (`CMS`)
- **Complaints (`/api/v1/complaints/[id]`)**:
  - Requires authenticated CMS session + live grant + **explicit case assignment** (`assignedToUserId === ctx.actor.id`) for all roles (`staff`, `admin`, `owner`).
  - Assigned **Staff** may read assigned complaints and save `draftResponse` only (cannot resolve, archive, set `legalHold`, or manage privacy requests).
  - Assigned **Admin / Owner** may resolve, archive, set `legalHold`, and `retentionUntil`.
- **Privacy Requests (`POST /api/v1/privacy-requests`, `PATCH /api/v1/privacy-requests/[id]`)**:
  - Separate workflow from public complaints (`private_core.privacy_requests`).
  - **Staff** is denied all privacy-request actions (`403 PRIVACY_ROLE_FORBIDDEN`).
  - Only an **explicitly assigned, designated Owner or Admin** (with live `admin` or `owner` grant) may read, review, approve, reject, complete, or apply `legalHold` / `retentionUntil`.
  - All mutations write redacted audit events (`privacy.request.*` / `complaint.*`) without leaking raw personal contact strings.

---

## 2. `SEO-01`–`SEO-04` Search Bounds & Benchmark Profile

- **Projection-only adapter**: Reads exclusively from `public_read.search_articles_index` joined/verified against `public_read.published_articles` (`withdrawn_at IS NULL`, `embargo_at <= now`) as `portal_reader`. Never exposes draft, private, withdrawn, or stale index entries.
- **Bounds & timeouts**:
  - Query string `q`: `1..120` chars (NFC-normalized, control chars rejected).
  - Pagination: `page` `1..50`, `limit` `1..20` (default `10`).
  - Autocomplete (`GET /api/v1/search/suggest`): `q` `2..64` chars, max `8` suggestions.
  - Rate cap: max `60` requests per `60s` per client key (`429 RATE_LIMITED`).
  - Deadlines: DB `SET LOCAL statement_timeout = '1000ms'`; HTTP request abort/timeout `<= 3000ms` (`504 SEARCH_TIMEOUT`).
- **Highlights & Privacy**: `ts_headline` output is HTML-escaped (only `<mark>`/`</mark>` tags emitted from escaped text); search logs record query length/count/latency only (no PII or raw IP).
- **Agreed Benchmark Pass Profile (`GET /api/v1/search`)**:
  - Corpus: `>= 100` synthetic indexed eligible articles (Indonesian + Balinese terms: Bangli, Kintamani, Susut, Tembuku, Batur, Penglipuran, Subak) + withdrawn/draft exclusions.
  - Concurrency: `5` concurrent clients, `50` requests (`warm` and `cold` measured separately).
  - Pass target: **warm p95 <= 300 ms** on local PostgreSQL.
