# M02 security verification

Protected render paths validate the current session through M01 before including workspace content. Each destination checks permission from the server-derived active grant. Existing M01 mutation APIs handle role changes, MFA and invitation redemption. Normal navigation uses full document requests with no automatic link prefetch. Role rotation and sign-out replace the document and notify other tabs using a timestamp without authentication material. Returning from browser history and tab visibility recheck session state.

CMS preserves private no-store and frame denial. An enforced per-request nonce CSP uses self-hosted media and fonts. The Next development runtime allowance for eval is development-only. Password and MFA form submissions use POST. The enrollment key and backup codes are displayed in memory during enrollment. Errors are mapped to Indonesian messages without passing through backend detail.

No new private table, grant, runtime credential, dependency or API was introduced. Verify CSP and cache behavior with live browser sessions before acceptance. The current navigation unit tests exercise the role allowlist but do not prove live browser session isolation, MFA or object scope. See the M01 security report for the accepted baseline evidence.

## Windows closeout verification — 2026-12-10

Live browser verification on `feature/m02-cms-workspace` (Node 26.15.0 recorded deviation, pnpm 12.25.1, disposable PostgreSQL 18.7 + S3Mock, three isolated browser sessions, synthetic accounts only):

- Authenticated `GET /masuk` now redirects server-side to `/` (M02-QA04). MFA challenge/enrollment stays on the login flow; expired, revoked, inactive or unavailable sessions still render the login form, with a truthful unavailable message when the auth service is down. No return URL is accepted, so no open redirect is possible. The redirect pair (`/` requires a valid session, `/masuk` requires the absence of one) cannot loop; a flapping session fails closed to the login form. Covered by `tests/m02-login-redirect.test.ts` (5 tests).
- Backup-code login verified live for Admin (single-use code consumed). Owner session revocation verified live: after revoking 2 staff sessions, the next navigation landed on `/masuk?status=sesi`. Back-after-logout lands on `/masuk?status=sesi` with no workspace restore.
- Denied destinations (`/penugasan` for Owner, `/konfirmasi` for Staff) return the same generic unavailable page as unknown addresses, with no unauthorized payload. Failed logins render a generic `role=status` message with no backend detail and no account-enumeration signal beyond the shared form.
- CSP (per-request nonce, self-hosted media/fonts, DENY framing) and `no-store` re-verified on live responses; browser console shows no application errors. Enrollment key and backup codes remain in-memory UI only; committed screenshots in `docs/development/evidence/m02-qa/` were reviewed and contain no password, token, session identifier, TOTP seed, QR code or backup code.
- Static scans on this checkout: Semgrep 1.189.0 `p/default`, 213 rules over 113 files (apps, packages, scripts, tests, infra), 0 findings, 0 errors; Gitleaks v8.28.0 over 224 git commits, 0 leaks.

Remaining before acceptance: physical-device and screen-reader verification (automated keyboard checks only: palette takes focus on Ctrl+K, Escape closes the palette, skip-link focus works, `role=status` announcements render — restoring focus to the palette trigger after Escape, which currently drops to body, is a recorded non-blocking follow-up), plus the independent acceptance review.
