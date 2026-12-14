# M07 authorization — Publication & Layout

The project owner explicitly authorized M07 Publication & Layout (PUB-01–PUB-05)
for local synthetic implementation on `feature/m07-publication-layout` from
merged main `f93d5f818f3fb1d8fad315383835e493c4c53fe6` (Batch 2 PR #14 merged),
using the approved master prompt `feature/m07-master-prompt@edd79c3`
(`docs/development/M07_MASTER_PROMPT.md`).

Execution: M07-00 shared contract first (centrally allocated migrations 015+,
DTOs, lock ordering, gates, lane scopes), then coordinated parallel lanes A–G.
Mandatory gates: publication integrity, legacy revision eligibility (v3-only;
v1/v2 require a new v3 revision + fresh independent approval), public
projection isolation (`portal_reader` zero access to private_core/ops),
SEC-16 payload integrity (canonical public payload bound and verified
independently of the revision digest; payload-only tampering fails closed with
durable incident evidence), safe media delivery, anti-judol.

Constraints carry over: local synthetic publication only (disposable
PostgreSQL/S3Mock, synthetic data); no production deployment, real public
launch, paid services, live R2 activation, real client data, M08+
implementation, or automatic merge without separate authorization. PR stays
draft and unmerged until acceptance.
