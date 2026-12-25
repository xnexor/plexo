# Security policy

## Supported versions

Only the latest FinchFetch release receives security fixes.

## Reporting a vulnerability

Please report vulnerabilities **privately**, not in a public issue. Use the
repository's private vulnerability reporting (Security tab → Report a
vulnerability) if it is enabled; otherwise contact the maintainers through
the repository without including exploit details in public.

Please include the FinchFetch version, your OS, and steps to reproduce.
Do not include real credentials, Telegram session data, `api_hash` values,
proxy passwords or personal files in a report.

## Scope notes

- **Telegram session:** signing in grants full account access. The session is
  stored locally, sealed with the OS keychain where available. Treat the
  app-data folder as sensitive.
- **Your Telegram `api_id`/`api_hash`** are your own credentials from
  my.telegram.org. FinchFetch ships none and never sends yours anywhere but
  Telegram.
- **Browser extension bridge:** the extension talks to FinchFetch on
  `127.0.0.1` only. Captured downloads include the cookies/headers the site
  needs; that data stays on your computer.
- **Proxy:** when enabled, Telegram and HTTP traffic uses your proxy. A proxy
  you do not trust can see that traffic's destinations.
- **Downloads themselves** can be malicious. FinchFetch does not scan
  downloaded files; use your OS protections before opening executables.
- **Unsigned builds:** if a release build is not code-signed/notarized, your
  OS may warn on first launch. Verify published checksums when available and
  only install builds from a source you trust.

Dependency vulnerabilities with no FinchFetch-specific impact can be reported
upstream; tell us privately if FinchFetch's use of a dependency makes it
exploitable here.
