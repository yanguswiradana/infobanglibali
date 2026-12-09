# M02 security verification

Protected render paths validate the current session through M01 before including workspace content. Each destination checks permission from the server-derived active grant. Existing M01 mutation APIs handle role changes, MFA and invitation redemption. Normal navigation uses full document requests with no automatic link prefetch. Role rotation and sign-out replace the document and notify other tabs using a timestamp without authentication material. Returning from browser history and tab visibility recheck session state.

CMS preserves private no-store and frame denial. An enforced per-request nonce CSP uses self-hosted media and fonts. The Next development runtime allowance for eval is development-only. Password and MFA form submissions use POST. The enrollment key and backup codes are displayed in memory during enrollment. Errors are mapped to Indonesian messages without passing through backend detail.

No new private table, grant, runtime credential, dependency or API was introduced. Verify CSP and cache behavior with live browser sessions before acceptance. The current navigation unit tests exercise the role allowlist but do not prove live browser session isolation, MFA or object scope. See the M01 security report for the accepted baseline evidence.
