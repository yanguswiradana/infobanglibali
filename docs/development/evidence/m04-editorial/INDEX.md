# M04 editorial UI evidence (synthetic, local-only)

D-ui shells (temp preview): `staff-workspace.png`, `admin-queue.png`,
`admin-mobile.png`, `owner-governance.png`.
Live authenticated pass (admin1, backup-code login, dev server port 3002):
`admin-queue-live.png` (desktop, exact-revision preview + diff selectors +
5-item checklist + disabled-with-reason buttons + locked denpasar row),
`admin-queue-mobile-live.png` (390px). Staff workspace as admin and owner
governance as admin both render `Akses dibatasi` (correct cross-role denial).
Console: React DevTools info + HMR only, zero errors. Unauthenticated
`/editorial` → 307 to `/masuk`. TOTP entry was verified via backup-code path
(ADMN-QA-11111); stale TOTP-cred json attempts returned 401 and were
superseded, not counted as pass.

All screens render Bahasa Indonesia, disabled-with-reason actions for
unlanded backend lanes, and the banner “Simulasi lokal — bukan status
publik”. No live/published status is shown anywhere.

- `staff-workspace.png` — staff own/assigned workspace + assignment detail.
- `admin-queue.png` — admin scoped queue (desk:bangli + locked denpasar row),
  exact-revision preview/diff, 5-item checklist.
- `admin-mobile.png` — same queue at mobile width.
- `owner-governance.png` — owner read-only metadata + freeze containment
  (disabled pending Lane C quorum).
