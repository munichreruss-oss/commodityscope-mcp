# Security Policy

## Supported versions

Security fixes are applied to the latest released version on `main` (currently
the 1.0.x line). Please reproduce issues against the latest `main` before
reporting.

## Reporting a vulnerability

Please do **not** open a public issue for a security problem. Use GitHub's private
vulnerability reporting:

https://github.com/munichreruss-oss/commodityscope-mcp/security/advisories/new

Include the affected version or commit, the transport (stdio or HTTP), minimal
reproduction steps or a proof of concept, the impact, and any suggested fix.
Never include real API keys, tokens, personal data, production access or raw
production logs.

This is a best-effort open-source project; we will acknowledge reports as soon as
reasonably possible. Please allow time for a fix before public disclosure. We do
not offer a bug bounty.

## Scope

In scope:

- The server code in this repository: `mcp/`, `public/mcp.php`, the discovery card
  and the registry metadata, and their default dependencies (the server has no
  third-party runtime dependencies).
- Protocol handling: JSON-RPC parsing, input validation, path and slug handling,
  response and file size limits, the PHP endpoint's rate limiting and access
  logging, and error handling that could leak data.

Out of scope:

- Availability or compatibility of the hosted service
  `https://commodityscope.com/mcp` and of third-party MCP clients.
- Accuracy, licensing or availability of CommodityScope market data, the
  methodology, website, database or calculation algorithms. Those are proprietary
  and are not part of this repository; report data issues through the normal
  CommodityScope site channels.
- Rate-limit evasion by using multiple IP addresses or sessions (a documented
  design property, not a vulnerability).
- Findings that require a self-hosted projection you do not own or operator
  access you were not granted.
- Missing hardening features that require a deployment choice (for example
  running the PHP server without TLS in front of it).

## Secrets and logs

Never commit API keys, tokens, `.env` files or private keys. The HTTP server
stores client IP addresses as keyed hashes in its JSONL access log; do not enable
or publish raw logs containing personal data. If you believe a secret was
committed or exposed, contact the maintainers privately right away.
