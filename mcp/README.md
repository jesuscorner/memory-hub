# `@memory-hub/mcp`

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes Memory Hub as tools for any MCP-compatible LLM client. It speaks **stdio** (default, for desktop/CLI clients) or **Streamable HTTP** (`MCP_TRANSPORT=streamable-http`, used by the `mcp-server` service in `docker-compose.yml`, profile `mcp`).

Do not give it the bootstrap admin token: mint a token bound to a dedicated agent (`./scripts/install.sh` does this and stores it as `MEMORY_HUB_MCP_TOKEN`).

## Tools

- `search_memory` — hybrid FTS + vector search
- `store_memory` — persist a memory (auto-deduped by content hash)
- `pack_context` — token-budgeted context bundle
- `list_memories` — paginated list
- `supersede_memory` — replace an existing memory and record the relation
- `resolve_conflict` — resolve a `conflict_pending` memory (`keep_new`, `keep_old`, or `keep_both`)
- `search_topics` — search topic clusters built by the worker
- `get_topic` — topic dossier: synthesis, sources and member facts
- `contrast_topic` — queue a re-synthesis of a topic (consensus vs. disputed sources)

## Install

```sh
cd mcp && bun install
```

## Configure a stdio client

Example client configuration (the format used by most desktop MCP clients):

```json
{
  "mcpServers": {
    "memory-hub": {
      "command": "bun",
      "args": ["run", "/path/to/memory-hub/mcp/src/index.ts"],
      "env": {
        "MEMORY_HUB_URL": "http://localhost:7780",
        "MEMORY_HUB_TOKEN": "<token minted with POST /admin/tokens, bound to an agent>",
        "MEMORY_HUB_WS": "default-ws"
      }
    }
  }
}
```

If you are already in the repository root, you can also run it with:

```sh
bun run mcp/src/index.ts
```

## Streamable HTTP security

- `MCP_HTTP_TOKEN` is required: every `/mcp` request must send `Authorization: Bearer <token>`.
- Requests with an `Origin` header not listed in `MCP_ALLOWED_ORIGINS` are rejected (DNS-rebinding / cross-site protection).
- `MCP_BIND_HOST` defaults to `127.0.0.1`; compose binds inside the container and publishes on host loopback only.

See [docs/MCP.md](../docs/MCP.md) for all variables. Tests: `bun test`.
