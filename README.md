<div align="center">

<img src="docs/public/logo.svg" width="84" height="84" alt="">

# Memory Hub

**Multi-tenant, persistent memory for AI agents.**<br>
Postgres + pgvector with Row-Level Security, hybrid retrieval with token-budgeted
context packing, a TypeScript SDK and an MCP server.

[![CI](https://github.com/jesuscorner/memory-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/jesuscorner/memory-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-online-2563eb.svg)](https://jesuscorner.github.io/memory-hub/)
[![Technical study](https://img.shields.io/badge/study-LoCoMo%2C%201%2C540%20questions-7c3aed.svg)](https://jesuscorner.github.io/memory-hub/STUDY)

[Documentation](https://jesuscorner.github.io/memory-hub/) · [Technical study](https://jesuscorner.github.io/memory-hub/STUDY) · [Quickstart](#quickstart) · [API](https://jesuscorner.github.io/memory-hub/API) · [Security model](#security-model)

</div>

Memory Hub gives a team of agents a shared, searchable memory with hard
boundaries between tenants, workspaces and agents. Agents write memories,
documents and conversation turns over HTTP. A worker extracts text, chunks,
embeds, classifies, extracts facts and entities, detects contradictions and
builds topic clusters. Retrieval fuses full-text and vector search and returns
context that fits a token budget, ready to drop into a prompt.

Originally built for a team of internal agents, where it ran in production.

## Measured on LoCoMo

A [technical study](https://jesuscorner.github.io/memory-hub/STUDY) measures Memory Hub on the LoCoMo benchmark
(10 conversations, 1,540 questions) against mem0 OSS, a naive RAG baseline and
full context, with mem0's own harness, the same models for every system and
metered cost. It also probes tenant isolation with deliberately wrong queries.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/study/accuracy-vs-context-dark.svg">
  <img src="docs/assets/study/accuracy-vs-context-light.svg" width="800" alt="Accuracy against the context each question costs: Memory Hub with transcripts 92.6 % at about 10,000 tokens, naive RAG 92.3 % at 1,100, full context 91.5 % at 23,300, mem0 86.5 % at 690, Memory Hub memories only 80.4 % at 450.">
</picture>

| System | Correct at top 20 | Correct at top 100 | Context at top 20 | Write cost |
|---|---|---|---|---|
| Naive RAG (one chunk per turn) | 92.3 % | 93.6 % | ≈ 1,100 tokens | $0.04 |
| **Memory Hub, memories + transcript** | 92.6 % | 91.7 % | ≈ 10,000 tokens | $0.91 (both modes) |
| Full context | – | 91.5 % | ≈ 23,300 tokens | – |
| mem0 OSS 2.2.1 | 86.5 % | 90.5 % | ≈ 700 tokens | $8.50 |
| **Memory Hub, memories only** | 80.4 % | 82.5 % | ≈ 450 tokens | $0.91 (both modes) |

What the numbers say:

- **Accuracy.** With transcripts stored next to the extracted memories, Memory
  Hub is level with naive RAG and full context. With extracted memories alone
  it is 6 points behind mem0: the default extraction is too lossy for detail
  questions.
- **Cost.** Writing memory took 3.5 million input tokens against mem0's 54
  million. The transcript mode pays for its accuracy at read time, with about
  ten times the context of naive RAG.
- **Isolation.** All 14 database-level checks pass: a query that forgets its
  filter reads nothing from another workspace, because Postgres refuses.
- **Latency.** The study found a quadratic-time step in the ranker. Fixing it
  took the median search from 10.5 s to 0.42 s.
- **The benchmark itself.** No memory system beats naive RAG on LoCoMo, which
  says as much about the benchmark as about the systems.

The [full study](https://jesuscorner.github.io/memory-hub/STUDY) ([source](docs/STUDY.md)) has the method, the
confidence intervals, the limitations and the threats to validity. Everything
needed to rerun it is in [`eval/locomo/`](eval/locomo/README.md), and the
judged answers of the published run are in
[`eval/locomo/published/`](eval/locomo/published/2026-12-02/).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" width="800" alt="Architecture: agents and MCP clients call the plugin-host API, which reads and writes Postgres under Row Level Security and optionally recalls from Qdrant. A worker takes jobs from Postgres, calls an OpenAI-compatible API and syncs Qdrant.">
</picture>

| Directory | What it is |
|---|---|
| `plugin/` | HTTP API (Bun + `postgres`): auth, scoping, search, context packing, admin |
| `worker/` | Asynchronous job runner: ingestion, enrichment, lifecycle, benchmarks |
| `sql/` | Ordered, idempotent migrations applied by `scripts/migrate.sh` |
| `mcp/` | MCP server (stdio or authenticated Streamable HTTP) |
| `sdk/typescript/` | Source-only TypeScript client; `sdk/python/` holds a minimal Python client |
| `eval/` | Retrieval eval harness, the LoCoMo study (`eval/locomo/`) and isolation probes (`eval/security/`) |
| `admin/` | Optional review UI (React + Vite, OIDC login) for memories and conflicts |
| `observability/` | Prometheus rules, Grafana dashboard, postgres-exporter queries |
| `docs/` | System, operations, API and architecture guides (VitePress) and `openapi.yaml` |

### How retrieval works

- **Hybrid search.** Postgres full-text search and vector recall are fused with
  Reciprocal Rank Fusion, then adjusted for recency, confidence, importance,
  pinning and temporal validity (`valid_from` / `valid_until`).
- **Two-stage vectors in pgvector.** Each embedding is stored at 4096
  dimensions plus a 1024-d `halfvec` slice (Matryoshka). HNSW over the slice
  finds candidates; exact cosine on the full vector re-ranks them.
- **Optional Qdrant.** With `VECTOR_BACKEND=qdrant`, Qdrant serves recall while
  Postgres hydrates, filters (including RLS) and ranks; on any Qdrant error the
  request falls back to pgvector and a metric records it.
- **Optional LLM re-ranker** (`"rerank": true`) for the final top-N.
- **Context packing.** `POST /context/pack` deduplicates, merges adjacent
  chunks, attaches matching topic briefs and fills a token budget.
- **Memory lifecycle.** Content-hash dedup, classification, contradiction
  detection with supersede/resolve, feedback scoring, TTL, decay and
  re-embedding when the model changes.

## Security model

Memory Hub is multi-tenant by design. These are the guarantees and their
limits; [SECURITY.md](SECURITY.md) has the reporting policy.

**Tenants, workspaces, users.** Every API token belongs to one tenant and one
user. Every non-admin request names a workspace with `X-Workspace-Id`; the
workspace must belong to the token's tenant and the user must be a member. A
token can additionally be bound to one workspace.

**Row Level Security.** The API connects to Postgres as `memory_hub_api`, a
dedicated login role created by the migrations: no `SUPERUSER`, no
`BYPASSRLS`, owns no table. Each request runs in a transaction that sets the
tenant, user, workspace and agent as transaction-local settings, and RLS
policies enforce them on memories, documents (chunks, embeddings, facts),
conversations and turns, memory relations, tabular datasets and rows,
episodes, entities (mentions, relations), summaries, feedback, topic clusters,
ingestion jobs (by tenant) and the audit log (tenant admins). Handlers also
filter by workspace explicitly, so a missing policy does not silently become a
cross-tenant read. The smoke test fails if any table the API can read lacks
RLS, except the identity tables below.

**Service-only tables.** `tenants`, `users`, `workspaces`,
`workspace_members`, `agents`, `agent_grants` and `api_tokens` have no RLS:
authentication must read them before a request scope exists. All application
access to them filters by the caller's tenant. `tenant_quotas` and the
`benchmark_*` tables are not granted to the API role at all.

**Agent identity.** Agents inside a workspace are separated by memory `scope`
(`private`, `shared` via grants, `workspace`, `public`). The agent a request
acts as is decided like this:

| Token | `X-Agent-Id` | Acts as |
|---|---|---|
| bound to agent A | omitted or `A` | A |
| bound to agent A | anything else | rejected (403) |
| unbound, non-admin | omitted | `default`, an agent with no special rights |
| unbound, non-admin | a main agent (`is_main`) or another user's `user:<id>` | rejected (403) |
| unbound, non-admin | any other id | that id |
| admin | any | that id |

Main agents read every agent's private memories, so only a token bound to the
main agent can act as it. **Agent-private isolation is a security boundary
only between agent-bound tokens**: with an unbound token, any member of the
workspace can pick any non-main agent label. Mint one agent-bound token per
agent (`POST /admin/tokens` with `workspace_id` and `agent_id`).

**What every workspace member can read.** Memory `scope` applies to memories;
documents are either private to their uploader or workspace-visible.
Everything else is workspace-visible, whatever agent the caller acts as:
conversations and their turns, episodes, entities and their relations, topic
clusters and their dossiers, and topic summaries. So that private and shared
memories never leak through that derived data, the worker builds topics,
dossiers, entities and topic summaries only from `workspace` and `public`
memories. Daily summaries are built per agent and are readable only by that
agent, main agents and admins (RLS). Do not write agent-private content into
conversations.

**Admin tokens.** `BOOTSTRAP_ADMIN_TOKEN` (from `.env`) is an admin of tenant
`default`. Admin tokens manage users, workspaces, agents, tokens, jobs and the
audit log of **their own tenant only**; they cannot mint tokens for another
tenant's users or workspaces. An admin token bound to a workspace administers
only that workspace (agents, members, tokens, jobs, audit) and can never mint
a token broader than itself; a token that expires can only mint tokens that
expire no later than it does. Reviewing memories (`truth_status`) and
overriding their content are admin-only. Jobs that belong to no tenant (global
housekeeping) are only visible to the operator through `psql`. Creating a new
tenant is an operator task (SQL); there is no API for it.

**Roles.** Workspace members have the role `owner`, `member` or `reader`.
Readers can list, get and search (`GET` routes and the search, context-pack
and dataset-query `POST` routes) and get 403 on every write.

**Other hardening.** The tabular dataset query endpoint compiles a closed set
of operators and aggregates (`count`, `sum`, `avg`, `min`, `max`) and binds
every client value, field paths included, as a parameter. `500` responses
return a generic message with a request id; details go to the logs. Rate
limiting is in memory and never writes to the database: per authenticated
token, plus a per-client budget for failed authentication (bad tokens then get
429; valid tokens are never locked out). The MCP HTTP
transport requires a bearer token and rejects unknown `Origin`s. Document
blobs are stored per tenant and workspace (`BLOBS_DIR/<tenant>/<workspace>/`),
so deleting a document never removes another workspace's file. Memories are
deduplicated per visibility owner, so a write never reveals that another
agent holds a private memory with the same text.

**Known limits.** The worker connects as the database owner (`memhub`) and is
therefore trusted not to mix tenants; it is not network-exposed. `/metrics`
requires `METRICS_TOKEN` (generated by the installer) and exposes per-tenant,
per-workspace and per-agent counts. Tenant quotas exist in the schema but are
not enforced. All ports bind to `127.0.0.1`; put a TLS-terminating reverse
proxy in front before exposing anything.

## Quickstart

Requirements: Docker with the compose plugin, `bash` (3.2 or later), `openssl`,
`curl`, `python3`. Bun is only needed to run the eval harness on the host.
`install.sh`, `migrate.sh` and `smoke-test.sh` run on Linux and macOS; a few
operator scripts (`qdrant-backup.sh`, `release-check.sh`) assume GNU coreutils
and bash 4.

Try it without any model (deterministic, lexical-only fake embeddings for
development):

```bash
git clone https://github.com/jesuscorner/memory-hub.git
cd memory-hub
./scripts/install.sh --fake-embed   # .env with random secrets, Postgres, migrations,
                                    # API + worker, MCP server with its own token
curl http://127.0.0.1:7780/healthz
./scripts/smoke-test.sh             # end-to-end checks, incl. tenant/agent isolation
```

For real use, point the embedding settings in `.env` at a model that returns
4096-dimensional vectors before installing: a local
[Ollama](https://ollama.com) with `qwen3-embedding:8b` (the default in
`.env.example`), or any OpenAI-compatible provider (see `.env.example`). Then
run `./scripts/install.sh` without `--fake-embed`. Worker enrichment
(classification, fact extraction, summaries) additionally needs
`OPENAI_API_KEY` for an OpenAI-compatible chat endpoint; without it, ingestion
and retrieval work and those jobs are marked failed.

The schema is managed only by `./scripts/migrate.sh`. It waits until Postgres
accepts TCP connections, applies each `sql/NNN_*.sql` file once, in order,
under an advisory lock, and sets the API role's password. To do it by hand:

```bash
cp .env.example .env               # replace every change-me value
docker compose up -d postgres
./scripts/migrate.sh
docker compose up -d
```

Optional profiles: `--profile qdrant` (also set `VECTOR_BACKEND=qdrant` and
`QDRANT_SYNC_ENABLED=true`), `--profile observability` (Prometheus `:9092`,
Grafana `:3300`), `--profile mcp`, `--profile fake-embed`. To attach the API to
a reverse-proxy network, copy `docker-compose.override.example.yml` to
`docker-compose.override.yml`.

## Using it

Mint a token for each agent, then send it with the workspace header. The
installer writes the admin token to `.env`; load it into your shell first:

```bash
export BOOTSTRAP_ADMIN_TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' .env | cut -d= -f2-)"   # from the repo root
ADMIN="Authorization: Bearer $BOOTSTRAP_ADMIN_TOKEN"
curl -X POST http://127.0.0.1:7780/admin/agents -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"id":"planner","workspace_id":"default-ws","name":"Planner"}'
TOKEN=$(curl -s -X POST http://127.0.0.1:7780/admin/tokens -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"name":"planner","workspace_id":"default-ws","agent_id":"planner"}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

# Store a memory (private to the planner agent)
curl -X POST http://127.0.0.1:7780/memories \
  -H "Authorization: Bearer $TOKEN" -H "X-Workspace-Id: default-ws" -H 'Content-Type: application/json' \
  -d '{"content":"User prefers concise answers.","memory_class":"preference","scope":"private"}'

# Hybrid search
curl -X POST http://127.0.0.1:7780/search \
  -H "Authorization: Bearer $TOKEN" -H "X-Workspace-Id: default-ws" -H 'Content-Type: application/json' \
  -d '{"query":"answer style","k":5}'

# Token-budgeted context for a prompt
curl -X POST http://127.0.0.1:7780/context/pack \
  -H "Authorization: Bearer $TOKEN" -H "X-Workspace-Id: default-ws" -H 'Content-Type: application/json' \
  -d '{"query":"answer style","token_budget":2000}'
```

Main routes: `/memories`, `/memories/search`,
`/memories/:id/{supersede,resolve,feedback,review}`, `/documents` (upload,
chunks, blob), `/conversations/:id/turns`, `/search`, `/context/pack`,
`/topics`, `/episodes`, `/datasets` (tabular data), `/admin/*`, `/audit`. The
contract is [docs/openapi.yaml](docs/openapi.yaml) (OpenAPI 3.1);
[docs/API.md](docs/API.md) is the readable guide and
[docs/MULTI-AGENT.md](docs/MULTI-AGENT.md) covers multi-agent setups.

### TypeScript SDK

```ts
import { MemoryHubClient } from "@memory-hub/sdk"; // sdk/typescript (source-only)

const hub = new MemoryHubClient({
  baseUrl: "http://127.0.0.1:7780",
  token: process.env.MEMORY_HUB_TOKEN!, // bound to one agent
  workspaceId: "default-ws",
});

await hub.createMemory({ content: "Deploys happen on Tuesdays.", type: "fact" });
const { memories } = await hub.search({ query: "when do we deploy?", k: 5 });
const pack = await hub.packContext({ query: "release process", token_budget: 1500 });
```

See [docs/SDK.md](docs/SDK.md).

### MCP server

`mcp/` exposes `search_memory`, `store_memory`, `pack_context`,
`list_memories`, `supersede_memory`, `resolve_conflict`, `search_topics`,
`get_topic` and `contrast_topic`.

- **stdio** for desktop/CLI clients: run `bun run mcp/src/index.ts` with
  `MEMORY_HUB_URL`, `MEMORY_HUB_TOKEN` (an agent-bound token) and
  `MEMORY_HUB_WS`.
- **Streamable HTTP** as the `mcp-server` compose service on
  `127.0.0.1:7782/mcp`. `install.sh` registers agent `mcp`, mints a token bound
  to it (`MEMORY_HUB_MCP_TOKEN`) and starts the service. Clients must send
  `Authorization: Bearer $MCP_HTTP_TOKEN`; requests with an `Origin` not listed
  in `MCP_ALLOWED_ORIGINS` are rejected.

See [docs/MCP.md](docs/MCP.md).

## Configuration

Everything is configured through `.env`; [.env.example](.env.example)
documents every variable. The most relevant:

| Variable | Default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | generated | Database owner; used by migrations and the worker |
| `MEMHUB_API_DB_PASSWORD` | generated | Password of the RLS-restricted `memory_hub_api` role |
| `BOOTSTRAP_ADMIN_TOKEN` | generated | Admin token of tenant `default` (min. 32 chars) |
| `EMBED_OPENAI_BASE_URL` / `EMBED_MODEL` | local Ollama, `qwen3-embedding:8b` | Embedding endpoint and model (4096-d) |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` | OpenAI, empty | Chat model for worker enrichment jobs |
| `VECTOR_BACKEND` / `VECTOR_FALLBACK` | `postgres` / `postgres` | Vector recall backend and fallback |
| `RERANK_MODEL` | empty | Enables the LLM re-ranker |
| `MCP_HTTP_TOKEN` / `MCP_ALLOWED_ORIGINS` | generated / empty | MCP HTTP authentication and allowed browser origins |
| `METRICS_TOKEN` | generated by `install.sh` | Required by `GET /metrics` (401 without it) |
| `TRUST_PROXY` | `false` | Key the failed-auth limiter by the rightmost `X-Forwarded-For` entry (only behind exactly one proxy that appends it) |
| `WORKER_CONCURRENCY` | `2` | Parallel worker jobs |

## Evaluation

The LoCoMo results are [at the top of this page](#measured-on-locomo) and in
[docs/STUDY.md](docs/STUDY.md). The repository also carries a quick harness for
checking the pipeline end to end.

### Retrieval smoke harness

A small, reproducible retrieval harness seeds a synthetic corpus into a
throwaway workspace, runs the queries and reports recall@k, MRR and latency:

```bash
export BOOTSTRAP_ADMIN_TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' .env | cut -d= -f2-)"   # from the repo root
curl -X POST http://127.0.0.1:7780/admin/workspaces -H "Authorization: Bearer $BOOTSTRAP_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"id":"eval-ws","name":"Eval","owner_id":"system"}'
WS=eval-ws SEED=eval/datasets/sample-seed.jsonl SEED_WAIT_MS=10000 ./scripts/eval.sh
```

Results are written to `eval/results/` (ignored by git). The bundled dataset is
tiny (14 memories, 10 queries): it checks the pipeline end to end rather than
measuring retrieval quality, and with `--fake-embed` the vectors are lexical.
Treat any number from it as a smoke signal, not a benchmark. Also included:
`scripts/bench-vector.sh` (same dataset against both vector backends),
`scripts/rag-graph-eval.sh` (expected entities and relations in the extracted
graph, synthetic golden set), and answer-level benchmarks in
`worker/src/benchmark/` (synthetic questions over the same seed corpus, seeded
by `sql/019`-`020`; they need a chat model) with thresholds enforced by
`scripts/benchmark-smoke.sh`.

## Development and CI

```bash
cd plugin && bun install && bun run typecheck && bun test   # also: worker/, mcp/, sdk/typescript/
./scripts/smoke-test.sh                                      # against a running stack
bash scripts/release-check.sh                                # hygiene before publishing
```

CI (`.github/workflows/ci.yml`) runs release hygiene, typechecks, unit tests,
the OpenAPI lint, the docs build, then the quickstart with fake embeddings, a
second migration run (must apply nothing), the smoke test and the eval.

## Operations

`/livez`, `/readyz`, `/healthz` and `/metrics` on the API; `:7781/healthz` and
`/metrics` on the worker. Scripts cover migrations, backup and restore
(`scripts/backup.sh`, `scripts/restore.sh`), workspace onboarding
(`scripts/onboard-workspace.sh`), Qdrant backfill, status and snapshots, and
re-embedding. Runbooks live in [docs/runbooks/](docs/runbooks/); the full
guide is [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Roadmap

- Run the worker under its own least-privilege role.
- Enforce tenant quotas in the API.
- An API for agent grants and tenant creation.
- A second, measurable round of the study: finer extraction, turn-sized
  transcript chunks, an event-time field, and LongMemEval.
- Packaged SDK/MCP releases beyond source-only mode.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
