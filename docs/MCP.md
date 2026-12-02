# MCP server

`mcp/` contains a Model Context Protocol server that exposes Memory Hub as
tools. It is a thin client over the same REST API, so its behaviour follows the
API and the OpenAPI contract.

## Tools

`search_memory`, `store_memory`, `pack_context`, `list_memories`,
`supersede_memory`, `resolve_conflict`, `search_topics`, `get_topic`,
`contrast_topic`.

## Identity

The server calls the API with `MEMORY_HUB_TOKEN`, a token minted with
`POST /admin/tokens`. Bind it to a dedicated agent so every memory it writes is
attributed to that agent and it cannot impersonate others.
`./scripts/install.sh` does this for you: it registers agent `mcp` in
`default-ws`, mints a token bound to it and stores it as `MEMORY_HUB_MCP_TOKEN`
in `.env`.

## Transports

### stdio (default)

For desktop MCP clients that spawn the server:

```json
{
  "mcpServers": {
    "memory-hub": {
      "command": "bun",
      "args": ["run", "/path/to/memory-hub/mcp/src/index.ts"],
      "env": {
        "MEMORY_HUB_URL": "http://127.0.0.1:7780",
        "MEMORY_HUB_TOKEN": "<token bound to an agent>",
        "MEMORY_HUB_WS": "default-ws"
      }
    }
  }
}
```

### Streamable HTTP

`MCP_TRANSPORT=streamable-http` serves `POST/GET/DELETE /mcp` (and `/healthz`).

- Every `/mcp` request needs `Authorization: Bearer $MCP_HTTP_TOKEN`. The server
  refuses to start without it, unless `MCP_HTTP_ALLOW_NO_AUTH=1` **and** it is
  bound to a loopback address.
- Requests carrying an `Origin` header are rejected (403) unless the origin is
  listed in `MCP_ALLOWED_ORIGINS` (comma-separated). This blocks web pages and
  DNS-rebinding attacks from driving the server through a browser; non-browser
  clients send no `Origin` and are unaffected.
- It binds `MCP_BIND_HOST` (default `127.0.0.1`). The compose service binds
  `0.0.0.0` inside the container and publishes the port on the host loopback
  only (`127.0.0.1:7782`). Put a TLS-terminating proxy in front before exposing
  it beyond the host.

Start it with `docker compose --profile mcp up -d mcp-server`.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `MEMORY_HUB_URL` | `http://localhost:7780` | API base URL |
| `MEMORY_HUB_TOKEN` | (required) | Minted API token, ideally agent-bound |
| `MEMORY_HUB_WS` | `default-ws` | Workspace sent as `X-Workspace-Id` |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `streamable-http` |
| `MCP_SERVER_PORT` | `7782` | HTTP port |
| `MCP_BIND_HOST` | `127.0.0.1` | HTTP bind address |
| `MCP_HTTP_TOKEN` | (required for HTTP) | Bearer token for `/mcp` |
| `MCP_ALLOWED_ORIGINS` | empty | Browser origins allowed to call `/mcp` |

## Development

```bash
cd mcp
bun install --frozen-lockfile
bunx tsc --noEmit
bun test            # auth and Origin checks (test/http-guard.test.ts)
```
