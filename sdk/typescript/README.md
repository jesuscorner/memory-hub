# `@memory-hub/sdk`

Minimal TypeScript client for the Memory Hub HTTP API. Source-only package — import directly with Bun, or run `tsc` against your own build.

## Usage

```ts
import { MemoryHubClient } from "@memory-hub/sdk";

const hub = new MemoryHubClient({
  baseUrl: "http://localhost:7780",
  token: process.env.MEMORY_HUB_TOKEN!, // ideally bound to one agent
  workspaceId: "default-ws",
  // agentId: "my-agent", // optional, sent as X-Agent-Id; must match an agent-bound token
});

// Store a memory
const { id, deduped } = await hub.createMemory({
  content: "User prefers concise answers.",
  type: "preference",
  importance: 0.8,
  pinned: true,
});

// Hybrid search
const res = await hub.search({ query: "answer style", k: 5, rerank: true });
console.log(res.memories);

// Token-budgeted context pack
const pack = await hub.packContext({ query: "deployment", token_budget: 2000 });
```

All methods accept and return shapes documented in [docs/openapi.yaml](../../docs/openapi.yaml).
