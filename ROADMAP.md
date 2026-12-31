# Roadmap

This roadmap describes direction, not commitments. Priorities can change based
on feedback, security, and data-licensing constraints.

## Current: v1.x

- Stable MCP contract: three read-only market-data tools (`search_markets`,
  `get_market_window`, `list_sectors`), one series per call, public windows of
  30 daily or 6 weekly/monthly points, plus the free `get_available_services`
  catalog of CommodityScope services and access levels (informational only).
- Node.js stdio reference and PHP Streamable HTTP endpoint kept in parity.
- Machine-readable discovery: server card, Official MCP Registry metadata,
  `outputSchema` and `structuredContent`.
- CI on every push and pull request: Node tests and PHP / Node parity.

## Next

- Broader client documentation and examples (Codex, Claude Code, Cursor, GitHub
  Copilot, Gemini CLI and others).
- Stronger protocol conformance tests and edge-case coverage.
- Self-hosting guidance for projection authors.
- Compatibility across supported MCP protocol versions and client versions.
- Transparent aggregate usage snapshots (see [`USAGE.md`](USAGE.md)).

## Out of scope

- The CommodityScope website, database, ingestion pipeline, calculation
  algorithms, methodology and published datasets.
- Full history or bulk access through MCP. The public server deliberately returns
  at most one series window per call; full history remains in My Desk.
- Paid features or personal accounts on the hosted endpoint.
- Hosting a replacement or fork for CommodityScope's data. The hosted endpoint is
  operated by the maintainers separately from this repository.

## How to influence the roadmap

Open an issue describing the use case, or send a pull request following
[`CONTRIBUTING.md`](CONTRIBUTING.md).
