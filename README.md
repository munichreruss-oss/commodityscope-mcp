# CommodityScope MCP Server

**14,034 tool calls · 777 market series accessed · 97.3% success rate · 32 days of production usage**

<sub>Hosted endpoint, 2026-11-29 to 2026-12-30. Aggregates from production logs; see [USAGE.md](USAGE.md) for definitions and caveats.</sub>

Read-only [Model Context Protocol](https://modelcontextprotocol.io) server for
CommodityScope published market assessments. It gives an AI agent a narrow entry
point to the published catalog and one series window at a time.

[![CI](https://github.com/munichreruss-oss/commodityscope-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/munichreruss-oss/commodityscope-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Four tools:

| Tool | Returns | Never returns |
| --- | --- | --- |
| `search_markets` | Series metadata: name, `slug`, canonical `url`, public `code`, sector, family, basis, currency, unit, frequency | Levels, dates, history |
| `get_market_window` | The newest published window of **one** series: 30 daily points or 6 weekly/monthly points, with `date`, `mid`, `low`, `high` | Other series, full history, the whole board |
| `list_sectors` | Commodity sectors and publication families with series counts | Levels, dates, series URLs |
| `get_available_services` | Catalog of CommodityScope services and access levels: CommodityScope MCP, My Desk, Partner API, CS Laboratory and Custom Analysis, with links and capabilities | Market data, prices, history, or any paid capability unlocked |

The three market-data tools serve the projection directory. `get_available_services`
is an informational catalog of CommodityScope services and access levels. It returns
product metadata only — no market data — and it does not sell, authenticate or unlock
paid services.

The catalog describes My Desk's history policy: accounts created and confirmed before
1 January 2027 keep the full published history, while accounts created from that date
receive 30-day and 90-day history windows.

Two transports implement the same contract:

| Path | Transport |
| --- | --- |
| `mcp/server.mjs` | stdio (Node.js); the reference implementation |
| `public/mcp.php` | Streamable HTTP, JSON responses (PHP); used by the hosted endpoint |

The hosted instance is `https://commodityscope.com/mcp` (no API key; 120 calls per
hour per session and IP). A snapshot of aggregate hosted usage is in
[USAGE.md](USAGE.md). This repository is the server implementation only — see
[Scope and license](#scope-and-license).

## Requirements

- **Node.js 20 or newer** for the stdio server and the Node tests.
- **PHP 8.1 or newer** with the `json` extension for the HTTP server and the
  Node↔PHP parity test.

There are no npm dependencies.

## Quick start (stdio)

The server reads a **projection directory**: a prebuilt, already-windowed set of
published data files. A synthetic fixture is included in the repository:

```bash
node mcp/server.mjs --data mcp/test/fixtures/data
```

A typical MCP client configuration:

```json
{
  "mcpServers": {
    "commodityscope": {
      "command": "node",
      "args": [
        "/absolute/path/to/commodityscope-mcp/mcp/server.mjs",
        "--data",
        "/absolute/path/to/projection"
      ]
    }
  }
}
```

Options:

| Option | Meaning |
| --- | --- |
| `--data <dir>` | Projection directory (`manifest.json` + `list.json` + `series/`) |
| `--max-calls <n>` | Tool calls per hour for this process (default `120`) |
| `--help`, `--version` | Usage / runtime version |

Without `--data` the server checks `CS_MCP_DATA_DIR`, then the CommodityScope
production layout (`private-data/<buildId>` named by `dist/release.json`), then the
newest local `tmp/public-data/<buildId>` build. For self-hosting, pass `--data` or
set `CS_MCP_DATA_DIR` explicitly.

The server never opens a database and never parses HTML: it reads the projection
directory and, for `get_available_services`, the product catalog
`public/mcp-services.json`. stdout carries the protocol; diagnostics go to stderr.

## Connect AI clients

Two options:

- **Hosted (no install):** add `https://commodityscope.com/mcp` as a Streamable
  HTTP MCP server. No API key or authentication header is required; the limit is
  120 tool calls per hour per session and IP.
- **Local (stdio):** run `node /absolute/path/to/commodityscope-mcp/mcp/server.mjs
  --data /absolute/path/to/projection` from your client configuration. The
  projection directory is described below.

Copy-paste files live in [`examples/`](examples/).

### Codex

Codex CLI, the IDE extension and the desktop app share `~/.codex/config.toml` (or
`.codex/config.toml` in a trusted project):

```toml
[mcp_servers.commodityscope]
url = "https://commodityscope.com/mcp"
```

Or from the CLI:

```bash
codex mcp add commodityscope --url https://commodityscope.com/mcp
```

For local stdio:

```toml
[mcp_servers.commodityscope]
command = "node"
args = ["/absolute/path/to/commodityscope-mcp/mcp/server.mjs", "--data", "/absolute/path/to/projection"]
```

See [`examples/codex-config.toml`](examples/codex-config.toml).

### Claude Code

```bash
claude mcp add --transport http commodityscope https://commodityscope.com/mcp
```

Local stdio:

```bash
claude mcp add commodityscope -- node /absolute/path/to/commodityscope-mcp/mcp/server.mjs --data /absolute/path/to/projection
```

### Cursor

Add to `.cursor/mcp.json` in a project or `~/.cursor/mcp.json` for the user:

```json
{
  "mcpServers": {
    "commodityscope": {
      "url": "https://commodityscope.com/mcp"
    }
  }
}
```

For local stdio use `command` and `args` instead of `url`; see
[`examples/cursor-mcp-stdio.json`](examples/cursor-mcp-stdio.json).

### GitHub Copilot in VS Code

For the Copilot harness, use the portable `mcpServers` format in
`~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json`), or in
`.mcp.json` at the workspace root:

```json
{
  "mcpServers": {
    "commodityscope": {
      "type": "http",
      "url": "https://commodityscope.com/mcp"
    }
  }
}
```

The legacy editor-managed `.vscode/mcp.json` uses a top-level `servers` object
instead of `mcpServers`. See
[`examples/copilot-mcp-config.json`](examples/copilot-mcp-config.json).

### Gemini CLI

```bash
gemini mcp add --transport http commodityscope https://commodityscope.com/mcp
```

Or in `~/.gemini/settings.json` (or `.gemini/settings.json`). Gemini CLI uses
`httpUrl` for Streamable HTTP; `url` means the legacy SSE transport:

```json
{
  "mcpServers": {
    "commodityscope": {
      "httpUrl": "https://commodityscope.com/mcp"
    }
  }
}
```

See [`examples/gemini-settings.json`](examples/gemini-settings.json).

### Any other MCP client

Use the Streamable HTTP endpoint `https://commodityscope.com/mcp` with no
authentication headers, or start the stdio server as shown in
[Quick start](#quick-start-stdio).

## Projection format

```text
projection/
  manifest.json
  list.json
  series/<slug>.json
```

- **`manifest.json`** — build metadata. `buildId` and `generatedAt` are used in
  answers; `schemaVersion`, `counts` and `files` are informational.
  ```json
  {
    "schemaVersion": 1,
    "buildId": "20260101T000000-example",
    "generatedAt": "2026-01-01T00:00:00.000Z",
    "counts": { "series": 1 },
    "files": 3
  }
  ```
- **`list.json`** — array of catalog cards. Each card carries `slug`, `name`,
  `path` (site path), `sector`, optional `family`, `code`, `basis`, `currency`,
  `unit`, `frequency`. `slug` must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$`.
  `url` is derived as `CS_SITE_URL` (default `https://commodityscope.com`) plus
  `path`. Search matches name, basis, sector and slug; `code` is returned but is
  not an input.
- **`series/<slug>.json`** — the same card fields plus `points`, an array of
  `{ "date": "YYYY-MM-DD", "mid": number|null, "low": number|null, "high": number|null }`.
  Missing values stay `null`. A series file is capped at 64 KiB.

The window is enforced by the server, not by trust: a daily series may carry at
most 30 points and every other cadence at most 6. A longer series is refused with
error code `window_overflow` instead of being silently truncated. The projection
must therefore be built already windowed.

`series_url` is the canonical link for the window: `url` with the public `code`
appended as `?series=<code>` when the `path` does not already carry a `series`
parameter. When citing a value, attach this link (or `url` when it is absent), the
assessment date of the point, the basis and the unit. These are published
assessments, not live exchange quotes.

## HTTP endpoint (PHP)

The production PHP server ships as a single script. Locally, with the fixture:

```powershell
$env:CS_MCP_DATA_DIR = (Resolve-Path "mcp/test/fixtures/data").Path
php -S 127.0.0.1:8091 public/mcp.php
```

The endpoint is `http://127.0.0.1:8091/mcp`. On a web server, ship `public/mcp.php`
as `mcp.php` and `public/mcp-services.json` as `mcp-services.json` in the docroot
(the hosted site maps `/mcp` to it). In the production layout the docroot contains
`release.json` with `{"buildId": "..."}` and the projection lives in
`../private-data/<buildId>/`; `CS_MCP_DATA_DIR` is the local-review override.

HTTP behaviour:

- `POST` one JSON-RPC 2.0 object per request, `Content-Type: application/json`.
- Server version `1.2.0`; supported protocol versions `2025-06-18`, `2025-03-26`,
  `2024-11-05` (default `2025-06-18`).
- `initialize` returns an `Mcp-Session-Id` header. Follow with
  `notifications/initialized` (202, empty body), then `tools/list` and
  `tools/call`. Send `Mcp-Session-Id` and the agreed `MCP-Protocol-Version` on
  later requests. A plain `GET` returns 405.
- `structuredContent` is returned for clients on `2025-06-18`; the text JSON in
  `content[0].text` stays for older clients. Tool errors are `isError: true`
  results with `{ "error": { "code", "message" } }`.
- Rate limit: 120 calls per hour per session and per IP, configurable with
  `CS_MCP_RATE_LIMIT` / `CS_MCP_RATE_WINDOW`. Requests over the limit return 429.
- The PHP endpoint keeps a JSONL access log with hashed client IPs (client name
  and version are recorded on `initialize`). Configure `CS_MCP_LOG_DIR` to choose
  where it goes.

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `CS_MCP_DATA_DIR` | — | Projection directory override (local review; `release.json` wins when valid) |
| `CS_MCP_RATE_LIMIT` / `CS_MCP_RATE_WINDOW` | `120` / `3600` | HTTP calls per window |
| `CS_MCP_RATE_DIR` | `sys_temp/cs-mcp-rate` | HTTP rate-limit counters |
| `CS_MCP_LOG_DIR` | `<root>/mcp-logs`, else `sys_temp/cs-mcp-logs` | HTTP access log |
| `CS_MCP_CF_RANGES` | — | Extra CIDR ranges trusted for `CF-Connecting-IP` |
| `CS_SITE_URL` | `https://commodityscope.com` | Origin used for `url` in the Node reference server |

## Usage

Aggregate usage of the hosted endpoint is published in [USAGE.md](USAGE.md).
Snapshot for 2026-11-29 to 2026-12-30 (32 complete UTC days): 14,034 valid tool
calls, 13,650 successful (97.3%), 2,192 sessions read at least one series and 777
distinct series were read. The snapshot contains aggregates only (no IPs,
sessions, queries or client names) and is updated manually.

## Tests

```bash
npm test                 # Node: data access, protocol, registry metadata (26 tests)
npm run test:mcp-http    # PHP ↔ Node parity on the same fixture (needs php in PATH)
```

The tests use only the synthetic fixture under `mcp/test/fixtures/data` and write
nothing to the repository. `scripts/testMcpHttp.mjs` starts the PHP built-in
server on an ephemeral port and compares every tool answer with the Node server.

## Layout

```text
.github/workflows/ci.yml  GitHub Actions: Node tests and PHP / Node parity
mcp/server.mjs          stdio transport, framing, JSON-RPC
mcp/data.mjs            projection loading, catalog search, window checks
mcp/tools.mjs           tool schemas, answers, process rate limit
mcp/registry/server.json  Official MCP Registry metadata record
mcp/test/               node:test suites and synthetic fixture
public/mcp.php          Streamable HTTP endpoint
public/mcp-services.json  Service catalog for get_available_services
public/.well-known/mcp/server-card.json  discovery card
scripts/testMcpHttp.mjs PHP ↔ Node parity test
examples/               Ready-to-copy client configurations
CHANGELOG.md            Release history
CONTRIBUTING.md         How to contribute
SECURITY.md             Vulnerability reporting
ROADMAP.md              Direction and scope
USAGE.md                Aggregate hosted usage snapshot
```

## Scope and license

This repository contains the **MCP server code only**. It does **not** contain the
CommodityScope website, database, ingestion pipeline, calculation algorithms,
methodology, published datasets or internal documentation; those remain
proprietary and are not licensed here. The MCP server is a reader: it cannot
calculate assessments and only serves a projection directory it is given plus the
static services catalog.

The source code in this repository is licensed under the [MIT License](LICENSE).
The license does not grant rights to the CommodityScope name or logo, or to any
CommodityScope data or service. The test fixture is synthetic and is not
published market data.
