# Contributing to CommodityScope MCP Server

Thanks for considering a contribution. This repository is the open-source MCP
server code: a Node.js stdio reference implementation and a PHP Streamable HTTP
endpoint that serve CommodityScope published data. The CommodityScope website,
database, ingestion pipeline, calculation algorithms, methodology and datasets
are proprietary and out of scope for this repository.

## Good areas to contribute

- Bug fixes and robustness of the MCP protocol handling.
- Keeping the Node.js and PHP implementations in parity.
- Tests and documentation.
- Client configuration examples for AI agents (Codex, Claude Code, Cursor,
  GitHub Copilot, Gemini CLI and others).
- Security hardening (see [`SECURITY.md`](SECURITY.md)).

## Development

Requirements:

- **Node.js 20 or newer** for the stdio server and Node tests.
- **PHP 8.1 or newer** with the `json` extension for the HTTP server and the
  PHP / Node parity test.

There are no npm dependencies and no build step.

```bash
npm test               # Node tests: data, protocol, registry metadata
npm run test:mcp-http  # PHP / Node parity on the same fixture
node mcp/server.mjs --data mcp/test/fixtures/data   # manual stdio run
```

Guidelines:

- If you change behaviour in one transport, update the other and keep
  `scripts/testMcpHttp.mjs` green.
- If you change a tool contract, update the JSON schemas, the README and the tests
  together.
- If you bump the runtime version, update `mcp/server.mjs`, `public/mcp.php`,
  `public/.well-known/mcp/server-card.json`, `package.json` and the version
  mentions in the docs in the same change. `mcp/test/registry.test.mjs` enforces
  that the Node, PHP and server-card versions match.
- Keep the public window contract: one series per data request, 30 daily points
  or 6 weekly/monthly points, no full history, no bulk export.
- Do not add production data, credentials or internal paths.

## Pull requests

1. Fork the repository and create a topic branch.
2. Keep changes focused; do not reformat unrelated files.
3. Add or update tests for behaviour changes.
4. Make sure `npm test` and `npm run test:mcp-http` pass locally and in CI.
5. Describe what changed and why, and call out any contract changes.
6. Do not include API keys, tokens, private logs, customer data or proprietary
   CommodityScope data or methods.

By contributing, you agree that your contribution is licensed under the
[MIT License](LICENSE). No CLA is required.

## Commit messages

Use short, imperative messages, for example
`fix: reject unknown arguments in search_markets` or
`docs: add a Codex configuration example`.

## Reporting bugs and requesting features

Open a GitHub issue. Include the version or commit, the client and transport
(stdio or HTTP), a minimal reproduction, and expected versus actual behaviour.
Do not paste secrets or full private logs. For security problems, do not open a
public issue — follow [`SECURITY.md`](SECURITY.md).
