# MCP Registry metadata

`server.json` is the versioned metadata record for the CommodityScope entry in the
Official MCP Registry (`com.commodityscope/market-data`). It holds only public
metadata: name, title, description, version, website, icons and the remote endpoint.
No keys, tokens or private files belong here.

`server.json.version` is the immutable version of the registry record; the runtime
version (`serverInfo.version` in `mcp/server.mjs` and `public/mcp.php`) is raised
separately. Current runtime version: **1.2.0**.

Publishing a new record version is done by the maintainers with the external
`mcp-publisher` CLI, not by this repository's tests or CI.
