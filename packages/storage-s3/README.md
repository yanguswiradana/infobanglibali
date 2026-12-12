# @ibb/storage-s3 — private S3-compatible object storage

M05 Lane A. Server-only abstraction over an S3-compatible endpoint.

- Local/CI provider: `adobe/s3mock:5.2.3` (`podman`/`docker` compose service
  `storage`, `http://127.0.0.1:9090`).
- Intended production provider: Cloudflare R2. **Not authorized live and not
  validated here.** No R2 connection, credential or bucket is used by this
  repository.

## Capability separation

Three explicit capabilities map to three distinct private buckets:

| capability  | purpose                                             | public access |
| ----------- | --------------------------------------------------- | ------------- |
| `quarantine`| direct-to-storage upload target before validation   | never         |
| `originals` | processed private originals (Lane B)                | never         |
| `variants`  | immutable processed derivatives (Lane B)            | never         |

The module intentionally exposes **no public-URL/`getPublicUrl` method**. There
is no public bucket, no CDN URL and no anonymous read path in Batch 2. M07
public derivatives are out of scope.

## Verified S3Mock behaviours (used by the M05 suites)

These were exercised against `s3mock:5.2.3` on 2026-12-12:

- Bucket creation: `PUT /<bucket>` returns `200` and is idempotent (409 when it
  already exists). Object `PUT` to a missing bucket returns `404 NoSuchBucket`
  (no implicit auto-create), so callers/tests must ensure buckets first.
- `PUT /<bucket>/<key>` returns `200` with `ETag` and `x-amz-object-size`.
- Presigned-style query parameters (`X-Amz-*`) on `PUT` are accepted.
- `HEAD` returns `200` + `Content-Length`/`ETag`, `404` when absent.
- `GET` returns the exact bytes; `DELETE` returns `204`.
- SigV4 `Authorization` headers are **not validated**; requests with any
  credentials succeed. S3Mock also does not enforce bucket policies or ACLs.

## S3Mock-vs-R2 gaps (documented, not claimed as verified)

1. **Signature enforcement.** The adapter always computes SigV4 (header and
   query signing), but S3Mock ignores it. R2 enforces signatures, clock skew
   and credential scope; that path is untested here.
2. **Bucket provisioning.** S3Mock auto-creates buckets; R2 does not. The
   production deployment must pre-create the three private buckets and scope
   credentials to them.
3. **Endpoint/region.** S3Mock is plain HTTP on loopback. R2 requires HTTPS, an
   account-specific endpoint and `region=auto` (default here). Path-style
   addressing is used; R2 bucket-level path style is supported, but only the
   S3Mock path is exercised.
4. **ETag semantics.** S3Mock returns an MD5-style single-part ETag. R2
   multipart ETags are not content MD5s. Integrity therefore never trusts
   `ETag`; finalize downloads the bounded object and recomputes SHA-256.
5. **Checksum headers / object lock / versioning / lifecycle.** S3Mock does not
   implement R2's checksum headers, object-lock or lifecycle rules. This
   adapter does not rely on them; immutable keys are enforced with
   `ifNoneMatch` pre-checks and DB uniqueness, and abandonment cleanup is
   application-driven.
6. **Presigned URL policy.** R2 limits presigned expiry (up to 7 days) and
   requires a valid signature; the adapter caps expiry at 1 hour and M05 uses
   short (~15 minute) capabilities.
7. **`ifNoneMatch` TOCTOU.** Immutable-key protection uses a `HEAD` existence
   check before `PUT`; two concurrent writers could still race between the
   check and the write because the S3Mock `PUT` path does not support
   conditional `If-None-Match: *`. R2 supports conditional writes, but that is
   not wired/verified here. Database uniqueness on `media_variants`
   `(asset_id, asset_version, variant)` and on `storage_key` remains the
   authoritative no-overwrite guard; a raced object is deleted by the worker.

## Safety properties

- Keys are generated server-side from `randomBytes(24)` and validated against
  a strict segment grammar; client filenames/MIME/size/checksum are never used
  to build keys.
- `putObject({ ifNoneMatch: true })` refuses to overwrite an existing key.
- `getObject` requires a `maxBytes` bound and rejects oversized objects.
- No API returns a browser-usable private URL; signed PUT capabilities are
  short-lived and scoped to one key.
