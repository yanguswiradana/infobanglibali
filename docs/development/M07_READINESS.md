# M07 readiness — BLOCKED, not authorized

M07 (Publishing, homepage, navigation) is NOT STARTED and has no
implementation authorization. This note records only what Batch 2
(M05 media + M06 taxonomy, `feature/batch-02-media-taxonomy`) leaves for it.

## What Batch 2 provides to M07
- v3-sealed revisions binding content + attribution + media/taxonomy
  manifests; publication gates (`MEDIA_*`, `TAXONOMY_*`) defer legacy v1/v2
  and fail closed on v3 mismatch — the eligibility contract PUB-01 consumes.
- Revision-scoped classification (1 primary category, ≤3 secondary, primary
  region where required, ≤10 tags) with stable article URLs and draft
  isolation preserved.
- Immutable media variants with checksums; no raw/quarantine original is ever
  publicly servable (private preview is authorized, no-store, attachment).
- `portal_reader` gains zero new access in 011–014; no public projection,
  CDN/R2 promotion, search indexing, or public redirect routing exists.

## Still required before M07 (not in Batch 2)
- Separate M07 authorization; production deployment stays forbidden.
- Official region dataset import (M06 exit criterion; synthetic data only).
- R2-as-production-provider integration approval (S3Mock is the only
  authorized backend) and public activation decision (M07 gate).
- PUB-01–PUB-05 implementation, SEC-05/10/11 verification, cache/rollback design.

No M07 code, route, or projection exists on this branch by design.
