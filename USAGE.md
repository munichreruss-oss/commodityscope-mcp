# Hosted endpoint usage

This is a manually maintained snapshot of aggregate usage of the hosted
CommodityScope MCP endpoint (`https://commodityscope.com/mcp`). It is published
for transparency; the live admin dashboard remains private.

## Snapshot: 2026-12-31

Period: **2026-11-29 through 2026-12-30** — 32 complete UTC days. The endpoint's
first logged day is 2026-11-29. Source: the production MCP JSONL journal, which
records `initialize` and `tools/call` events.

| Metric | Value |
| --- | --- |
| Valid tool calls | 14,034 |
| Successful tool calls | 13,650 (97.3%) |
| `get_market_window` calls (successful) | 10,458 (10,230) |
| `search_markets` calls (successful) | 3,378 (3,222) |
| `list_sectors` calls (successful) | 198 (198) |
| Sessions that called a tool | 3,038 |
| Sessions that read at least one series | 2,192 |
| Distinct series read | 777 |
| Average valid tool calls per day | 438.6 |
| Median / busiest day | 355 / 1,244 valid tool calls |
| Connection requests (`initialize`) | 19,041 |
| Calls to a non-existent tool (refused) | 108 |

Month split: November 29–30: 165 valid tool calls (146 successful); December
1–30: 13,869 valid tool calls (13,504 successful).

## Definitions and caveats

- A **valid tool call** is a logged `tools/call` for one of the three published
  tools: `search_markets`, `get_market_window` or `list_sectors`. Calls to any
  other tool name (108 in this period) are refused and excluded from valid
  totals.
- A **successful tool call** is a logged tool result with `status: ok`.
  Failed tool calls are logged results with a non-ok status (for example invalid
  arguments, unknown series or window overflow). Requests rejected before tool
  execution, including HTTP 429 rate limits, are not recorded as tool calls.
- **Sessions** are distinct hashed-IP plus session-prefix pairs recorded in the
  journal. A session is a connection, not a person. `initialize` requests include
  automated liveness and catalog probes, so 19,041 connection requests are not
  19,041 users.
- A **series read** is a successful `get_market_window`. **Distinct series read**
  counts different series slugs among those successful reads.
- Client names and versions are self-reported by clients; they are not used in
  this snapshot.
- The journal records only `initialize` and `tools/call`. `tools/list`, `ping`,
  notifications and protocol errors before tool execution are not represented.
- Not included: website visits, the partner API feed, My Desk activity or any
  non-MCP traffic.
- **Privacy:** this snapshot contains aggregates only. IP addresses, session
  identifiers, client names, search queries and requested series are not
  published.

## Updating

The numbers are a static snapshot, not a live counter. They are recalculated
manually from the production journal for a stated period of complete UTC days.
The public server code in this repository does not include the production data
journal.
