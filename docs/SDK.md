# TypeScript SDK

`sdk/typescript/` contains `MemoryHubClient`, a small typed client for the REST
API: memories, hybrid search, context packing, documents, conversations and
health.

```ts
import { MemoryHubClient } from "@memory-hub/sdk";

const hub = new MemoryHubClient({
  baseUrl: "http://127.0.0.1:7780",
  token: process.env.MEMORY_HUB_TOKEN!, // minted with POST /admin/tokens, ideally agent-bound
  workspaceId: "default-ws",
  // agentId: "my-agent",  // only needed with unbound tokens; must match a bound token's agent
});

await hub.createMemory({ content: "User prefers concise answers.", type: "preference", importance: 0.8, pinned: true });
const res = await hub.search({ query: "answer style", k: 5 });
const pack = await hub.packContext({ query: "deployment rollback", token_budget: 2000 });
```

With an agent-bound token the agent identity comes from the token; sending a
different `agentId` is rejected with 403. See the README, section "Security
model".

Sources: `sdk/typescript/src/client.ts`, `types.ts`, `index.ts`.
A minimal Python client lives in `sdk/python/memory_hub_sdk.py`.

```bash
cd sdk/typescript && bun install --frozen-lockfile && bunx tsc --noEmit
```
