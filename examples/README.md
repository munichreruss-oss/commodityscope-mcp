# Connection examples

The hosted CommodityScope MCP endpoint is `https://commodityscope.com/mcp` — a
Streamable HTTP server with no authentication headers and a limit of 120 tool
calls per hour per session and IP.

Copy a configuration below into your client. For local stdio, replace the
placeholder paths with the absolute path to this repository and to your projection
directory (`manifest.json` + `list.json` + `series/`).

| Client | Hosted HTTP | Local stdio |
| --- | --- | --- |
| Codex | [`codex-config.toml`](codex-config.toml) | same file, commented lines |
| Claude Code | command in the [README](../README.md#claude-code) | command in the README |
| Cursor | [`cursor-mcp.json`](cursor-mcp.json) | [`cursor-mcp-stdio.json`](cursor-mcp-stdio.json) |
| GitHub Copilot in VS Code | [`copilot-mcp-config.json`](copilot-mcp-config.json) | README, Quick start |
| Gemini CLI | [`gemini-settings.json`](gemini-settings.json) | README, Quick start |

Configuration locations:

- **Codex:** `~/.codex/config.toml`, or `.codex/config.toml` in a trusted project.
- **Claude Code:** `claude mcp add --transport http commodityscope https://commodityscope.com/mcp`.
- **Cursor:** `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` for the user.
- **GitHub Copilot:** `~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json`), or `.mcp.json` at the workspace root. The legacy editor-managed `.vscode/mcp.json` uses a `servers` object instead of `mcpServers`.
- **Gemini CLI:** `~/.gemini/settings.json` or `.gemini/settings.json`; the CLI command is `gemini mcp add --transport http commodityscope https://commodityscope.com/mcp`.

These files were checked against the vendors' documentation in December 2026.
Client configuration formats can change; if a snippet no longer works, please open
an issue.
