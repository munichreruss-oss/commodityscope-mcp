# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-31

### Changed

- MCP tool descriptions, `initialize.instructions` and `get_available_services` now
  describe the My Desk history policy: accounts created and confirmed before
  1 January 2027 keep the full published history; accounts created from that date
  can view 30-day and 90-day history windows.
- `public/mcp-services.json` reflects the new My Desk history capabilities and notes.
- Runtime version bumped to 1.2.0.

## [1.1.0] - 2026-12-31

### Added

- `get_available_services`: a free read-only tool returning the CommodityScope
  service catalog and access levels (CommodityScope MCP, My Desk, Partner API,
  CS Laboratory, Custom Analysis), with links, public prices and capabilities.
- Single service catalog file `public/mcp-services.json`, read by both the Node
  and PHP servers.
- A short, neutral sentence in `initialize.instructions` pointing to the services
  catalog.
- Node and PHP tests for the new tool, its output schema, and PHP / Node parity.

### Changed

- Runtime version bumped to 1.1.0. The paid services are informational catalog
  entries only; no paid tools are exposed in `tools/list` and no paid capability
  is unlocked by this server.

## [1.0.0] - 2026-12-31

First stable release of the open-source CommodityScope MCP Server.

### Added

- Node.js stdio MCP server (reference implementation) with three read-only
  tools: `search_markets`, `get_market_window`, `list_sectors`.
- PHP Streamable HTTP endpoint (`public/mcp.php`) implementing the same contract,
  with session and IP rate limiting (120 calls per hour) and JSONL access log.
- `outputSchema` and `structuredContent` for tool results, with a text JSON
  fallback for older clients.
- Discovery card (`public/.well-known/mcp/server-card.json`) and Official MCP
  Registry metadata (`mcp/registry/server.json`).
- Synthetic fixture, Node test suite and PHP / Node parity test.
- MIT License and self-hosting documentation.
- GitHub Actions CI: Node 20 and 22 tests, PHP 8.3 parity.
- Ready-to-copy connection examples for Codex, Claude Code, Cursor, GitHub
  Copilot and Gemini CLI.
- Contributing, security and roadmap guides.
- Aggregate hosted usage snapshot ([USAGE.md](USAGE.md)).

[1.0.0]: https://github.com/munichreruss-oss/commodityscope-mcp/releases/tag/v1.0.0
[1.1.0]: https://github.com/munichreruss-oss/commodityscope-mcp/releases/tag/v1.1.0
[1.2.0]: https://github.com/munichreruss-oss/commodityscope-mcp/releases/tag/v1.2.0
