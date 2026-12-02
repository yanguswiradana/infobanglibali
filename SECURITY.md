# Security policy (draft)
Target OWASP ASVS Level 2; validate applicable controls before launch. Threats include account takeover, gambling SEO spam, stored XSS, malicious uploads, privilege escalation, supply-chain compromise and data loss.
- Separate CMS/public deployments, secrets and database privileges.
- MFA for staff, server-side authorization on every protected operation, explicit role switching with reauthentication for elevation, session rotation and actor audit.
- Structured rich text, allowlisted URL schemes, sanitized rendering, image validation/re-encoding, CSP, rate limits and CSRF protection.
- Content integrity checks for hidden links and suspicious changes, revision history, protected external audit logs and rollback.
- Dependency scanning, secret scanning, security tests, backup/PITR and restore drills.
Report suspected incidents privately to the designated security owner (TBD); never publish credentials in issues. Contain compromised accounts, preserve evidence, restore verified content and investigate root cause. Incident contacts, retention and RTO/RPO TBD. No controls are implemented yet.
