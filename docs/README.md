# Memory Hub documentation

This folder holds the functional, technical and operational documentation. It
is also a [VitePress](https://vitepress.dev) site:

```bash
cd docs
bun install --frozen-lockfile
bun run docs:dev     # local preview
bun run docs:build   # static build (CI runs this)
```

## Contents

| Page | What it covers |
|---|---|
| [SYSTEM.md](./SYSTEM.md) | Purpose, components, data model, write/search/ingestion flows, jobs, security model |
| [OPERATIONS.md](./OPERATIONS.md) | Install, configuration, migrations, Qdrant, smoke/eval/benchmark, backup/restore, troubleshooting |
| [API.md](./API.md) | Human-oriented REST reference: auth headers, endpoints, examples |
| [openapi.yaml](./openapi.yaml) | Authoritative OpenAPI 3.1 contract |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Internal design: pipelines, vector fallback, Postgres/Qdrant consistency, scaling |
| [MULTI-AGENT.md](./MULTI-AGENT.md) | Several agents in one workspace, agent identity, sharing conventions |
| [SDK.md](./SDK.md) / [MCP.md](./MCP.md) | TypeScript SDK and MCP server |
| [OBSERVABILITY.md](./OBSERVABILITY.md) | Metrics, dashboards, health endpoints |
| [STUDY.md](./STUDY.md) | Technical study: LoCoMo benchmark against mem0, RAG and full context; cost; tenant-isolation probe |
| [PACKAGING.md](./PACKAGING.md) | Portability and publishing checklist |
| `runbooks/` | Failed jobs, Qdrant recovery |

When documents disagree, the order of precedence is: source code, then
`openapi.yaml` for the public API, then `SYSTEM.md`/`OPERATIONS.md`, then the
root `README.md`.
