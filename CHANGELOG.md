# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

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
