# Memory Hub system guide

Memory Hub is a persistent memory layer for AI agents and applications. It combines structured memories, documents, conversations, hybrid retrieval and operational tooling in a single self-hosted stack.

## 1. Goals

Memory Hub addresses five problems at once:

1. persist useful memory across agent sessions;
2. retrieve context with good quality (full-text + vector + optional re-ranking);
3. manage the memory lifecycle (deduplication, conflicts, supersede, decay, TTL);
4. ingest documents and turn them into reusable chunks and facts;
5. expose all of the above through a REST API, an SDK and an MCP server that can be operated in production.

It is neither just a vector database nor an agent runtime: it is a **memory control plane** for agents.

## 2. Components

### `plugin-host`

Bun HTTP service that exposes the public REST API.

Responsibilities:

- Bearer token authentication;
- resolution of `tenant_id`, `workspace_id` and `agent_id`;
- CRUD for memories, documents, conversations and datasets;
- hybrid search and context packing;
- Prometheus metrics;
- health, readiness and liveness probes.

Default port: `7780`. It connects to Postgres as the dedicated `memory_hub_api` role, so Row-Level Security applies to every query it runs (see [Security and authentication](#_5-security-and-authentication)).

### `worker`

Asynchronous Bun process that consumes `ingestion_jobs` from Postgres.

Responsibilities:

- text extraction;
- chunking;
- embeddings;
- fact extraction;
- auto-linking;
- re-embedding;
- decay/TTL;
- memory classification;
- conflict detection;
- topic clustering;
- syncing embeddings to Qdrant.

It exposes internal health and metrics on port `7781`. The worker is a trusted background service and connects as the `memhub` owner role.

### `postgres + pgvector`

The canonical source of truth.

It stores:

- tenants, users, workspaces, memberships, agents and API tokens;
- memories and tags;
- relations between memories;
- embeddings for memories, documents and chunks;
- documents, chunks and derived facts;
- conversations and turns;
- tabular datasets;
- episodes, entities and topic clusters;
- asynchronous jobs;
- the audit log;
- Qdrant sync state.

Vector retrieval in Postgres uses:

- `vector(EMBED_DIM)` for exact distance;
- `halfvec(1024)` for two-stage recall with HNSW when pgvector is the read backend.

### `qdrant` (optional)

Optional high-performance index for semantic recall.

Role in the design:

- Postgres remains the source of truth.
- Qdrant returns vector candidates faster.
- Hydration, final filters, exact re-ranking, RRF, recency decay, MMR and fallback stay in Memory Hub.

Collections:

- `memhub_memories`
- `memhub_chunks`

### `tika`

Apache Tika extracts text from PDF, DOCX, HTML, Markdown and the other formats Tika supports.

### `mcp-server`

MCP server that exposes memory tools to MCP clients. See [MCP](/MCP).

### Embedding and LLM endpoints

Memory Hub talks to OpenAI-compatible endpoints (OpenAI, OpenRouter, Ollama's OpenAI-compatible API, and similar) for:

- embeddings (`EMBED_OPENAI_BASE_URL`, `EMBED_MODEL`, `EMBED_DIM`);
- classification, extraction and re-ranking models, configured through environment variables.

For CI and quickstarts without a model, the compose profile `fake-embed` starts a deterministic, development-only embedding server. Its vectors only capture lexical overlap, so do not use it to judge retrieval quality.

### Observability

Optional compose profile `observability`:

- Prometheus
- Grafana
- postgres-exporter

## 3. High-level topology

```text
agents / apps / SDK / MCP
            |
            v
     plugin-host (:7780)  -- connects as memory_hub_api (RLS enforced)
            |
     ----------------------
     |                    |
     v                    v
 Postgres (SoT)        Qdrant (optional vector recall)
     ^
     |  connects as memhub (owner)
   worker (:7781)
     |
     +--> Tika
     +--> embedding / LLM endpoint
```

## 4. Conceptual model

### Tenancy and scope

Most entities live inside a **tenant** and, usually, a **workspace**.

- **tenant**: the top-level isolation boundary (an organization).
- **workspace**: a logical container of shared memory inside a tenant.
- **agent**: a logical agent identity inside a workspace.
- **memory scope**: `private`, `workspace`, `shared`, `public`.

Memory scopes control which agents in a workspace can read a memory:

| Scope | Readable by |
|---|---|
| `private` | the agent that wrote it |
| `workspace`, `public` | every agent in the workspace |
| `shared` | the writing agent, plus agents it granted `read` through `agent_grants` |

An agent flagged `is_main` can read every memory in its workspace. The default scope for new memories is `workspace`. See [Multi-agent](/MULTI-AGENT) for when agent-level isolation is an actual security boundary.

### Memories

A memory carries:

- `content`
- `type`
- `category`
- `memory_class`
- `importance`
- `confidence`
- `origin`
- `status`
- `content_hash`
- `tags`
- `project_id` / `session_id`
- temporal validity (`valid_from` / `valid_until`)
- conflict and supersede fields

Statuses:

- `active`
- `superseded`
- `conflict_pending`
- `archived`
- `deleted`

### Relations between memories

Table `memory_relations`, with kinds:

- `supports`
- `contradicts`
- `supersedes`
- `related`
- `duplicate_of`

### Documents

Documents are stored as a blob on local disk (`data/blobs/<tenant>/<workspace>/<sha256 prefix>/<sha256>`) plus metadata in Postgres; content is deduplicated per workspace only.

Pipeline:

1. upload;
2. text extraction;
3. chunking;
4. per-chunk embeddings;
5. document embedding;
6. fact extraction;
7. auto-linking.

### Conversations

Conversations store turns, can be closed explicitly, and are then summarized and mined for memories asynchronously.

### Datasets

Tabular datasets for lightweight analytical use through the API.

## 5. Security and authentication

Authentication lives in `plugin/src/auth.ts`. The full security model is described in the [Security model section of the README](https://github.com/jesuscorner/memory-hub#security-model); this is a summary.

Request headers:

- `Authorization: Bearer <token>` (required)
- `X-Workspace-Id: <workspace>` (required)
- `X-Agent-Id: <agent>` (optional; rules below)

Tokens:

- `BOOTSTRAP_ADMIN_TOKEN` (from `.env`) is an admin token for tenant `default`, user `system`. Use it to provision the first users, workspaces and tokens.
- Tokens minted with `POST /admin/tokens` are stored in `api_tokens` as SHA-256 hashes, with optional expiry and revocation. A token can be bound to a workspace and to an agent.

Workspace checks:

- the workspace must belong to the token's tenant;
- non-admin users must be members of the workspace (`workspace_members`);
- a workspace-bound token only works for that workspace.

Agent identity:

- **agent-bound token**: `X-Agent-Id` must equal the bound agent, or be omitted;
- **unbound non-admin token**: `X-Agent-Id` is optional and defaults to `default`; it cannot act as an agent flagged `is_main` (403);
- **admin token**: may set any `X-Agent-Id`.

Agent-private memory isolation is a security boundary only when agents use agent-bound tokens. With unbound tokens the agent id is a label inside the workspace.

### Database roles and Row-Level Security

- `memhub` owns the schema. It is used only by migrations and by the worker.
- `memory_hub_api` is a dedicated `LOGIN` role: `NOSUPERUSER`, `NOBYPASSRLS`, and not the owner of any table. The API connects as this role.

Every API request runs inside a transaction opened by `withScope()`, which sets the tenant, user, workspace and agent with `SET LOCAL`. RLS policies then filter by tenant and workspace on memories, documents (and their chunks, embeddings and facts), conversations and turns, memory relations, tabular datasets and rows, episodes, entities (and mentions and relations), memory summaries, memory feedback, topic clusters, ingestion jobs (by tenant) and the audit log (tenant admins only).

Identity tables (`tenants`, `users`, `workspaces`, `workspace_members`, `agents`, `agent_grants`, `api_tokens`) are service-only: authentication reads them before a scope exists, and the code always filters them by tenant. `tenant_quotas` and `benchmark_*` are not granted to the API role at all (tenant quotas exist in the schema but are not enforced by the API yet; benchmarks are worker/eval only).

### Error responses and rate limiting

- `500` responses return `{"error":"internal error","request_id":"..."}`; details go only to the logs.
- Rate limiting is in memory, per authenticated token, plus a per-client-IP limit on failed authentication attempts. It does not write to the database.

## 6. Main flows

### 6.1. Create a memory

Route: `POST /memories`

1. authenticate the request;
2. validate the body;
3. compute the content embedding;
4. upsert by `(workspace_id, content_hash)`;
5. insert tags;
6. write an audit entry;
7. store the canonical embedding in Postgres;
8. a SQL trigger enqueues `sync_qdrant`;
9. triggers enqueue classification and conflict detection.

Result:

- `created=true` when the memory is new;
- `deduped=true` when it collides by hash.

### 6.2. Upload a document

Route: `POST /documents`

Accepted formats:

- `multipart/form-data` with a `file` field;
- JSON with `filename` + `content_b64`.

Asynchronous flow:

1. persist the blob and the document record;
2. enqueue `extract_text`;
3. the worker runs the rest of the pipeline.

### 6.3. Conversations

Routes:

- `POST /conversations`
- `POST /conversations/:id/turns`
- `POST /conversations/:id/close`
- `GET /conversations/:id/turns`

When a conversation is closed, the worker summarizes it and extracts memories from its turns.

### 6.4. Conflicts and supersede

Routes:

- `POST /memories/:id/supersede`
- `POST /memories/:id/resolve`

Semantics:

- `supersede`: marks a memory as replaced by another existing memory (`by_id`).
- `resolve`: resolves a `conflict_pending` memory with `keep_new`, `keep_old` or `keep_both`.

## 7. Search pipeline

Routes:

- `POST /search`
- `POST /memories/search`
- `POST /context/pack`

### 7.1. Stages

1. embed the query;
2. full-text search in Postgres;
3. vector recall:
   - pgvector when `VECTOR_BACKEND=postgres`;
   - Qdrant when `VECTOR_BACKEND=qdrant`;
4. hydrate candidates from Postgres;
5. exact re-ranking on the full vector in SQL;
6. Reciprocal Rank Fusion;
7. optional pinned-first ordering;
8. recency decay;
9. optional MMR;
10. minimum-score filter;
11. optional LLM re-ranking.

### 7.2. pgvector path

- ANN recall over `embedding_small` (`halfvec(1024)`);
- exact re-ranking on the full `embedding`;
- no extra dependency, simple to operate.

### 7.3. Qdrant path

- Qdrant returns candidate IDs by vector similarity;
- Memory Hub hydrates those IDs from Postgres;
- it applies final filters, snippets and exact re-ranking;
- the public semantics stay the same.

Benefits: lower vector-recall latency with the same contract and a safe fallback to pgvector.

### 7.4. Fallback

If `VECTOR_BACKEND=qdrant` and recall fails:

- with `VECTOR_FALLBACK=postgres`, search falls back to pgvector;
- the metric `memhub_vector_fallback_total` is incremented;
- the request still succeeds.

### 7.5. Context packing

`POST /context/pack` reuses the search core and then:

- deduplicates memories by `content_hash`;
- merges adjacent chunks of the same document;
- can re-rank the union of memories and chunks;
- fills greedily up to `token_budget`.

Main response fields:

- `tokens_used`
- `tokens_budget`
- `items_dropped`
- `k_returned`
- `generated_at`
- `items[]`

## 8. Qdrant sync

Memory Hub uses a **dual-index** model:

- Postgres always keeps the canonical embedding.
- Qdrant is an indexed replica for fast reads.

What is synced:

- `memory_embeddings` → `memhub_memories`
- `document_chunk_embeddings` → `memhub_chunks`

Tracking columns: `qdrant_synced_at`, `qdrant_point_id`, `qdrant_sync_error`.

SQL triggers enqueue `sync_qdrant` when an embedding is inserted, when its vector, model or dimension changes, and when it is deleted. The worker performs the actual upsert or delete in Qdrant.

Operational scripts:

- `scripts/qdrant-backfill.sh` backfills existing embeddings;
- `scripts/qdrant-status.sh` reports sync state and errors;
- `scripts/bench-vector.sh` compares `postgres` and `qdrant`.

## 9. Worker and jobs

The worker reads `ingestion_jobs` with:

- `FOR UPDATE SKIP LOCKED`;
- a timeout per job kind;
- a heartbeat every 15 seconds;
- a reaper for stuck jobs;
- fairness so short jobs are not starved.

Main job kinds:

- `extract_text`, `chunk`, `embed_chunks`, `embed_doc`, `extract_facts`, `auto_link`
- `summarize_conversation`, `extract_memories_from_turns`
- `classify_memory`, `detect_conflict`, `detect_conflicts_batch`
- `reembed`, `decay`, `purge_retired`
- `cluster_topics`, `synthesize_cluster`
- `sync_qdrant`

Jobs created through the API carry the tenant they belong to. Jobs without a tenant (global housekeeping such as `decay`) are visible only to operators, through `psql` or metrics.

## 10. Observability

Unauthenticated routes:

- `GET /healthz`
- `GET /livez`
- `GET /readyz`
- `GET /metrics` (no API token; it requires `Authorization: Bearer $METRICS_TOKEN` instead)

`/metrics` exposes per-workspace and per-agent counts as labels; keep it on a private network. Details in [Observability](/OBSERVABILITY).

## 11. Performance

Relevant parameters:

- `WORKER_CONCURRENCY`
- `EMBED_BATCH_SIZE`
- `REEMBED_BATCH`
- `VECTOR_BACKEND`
- `VECTOR_FALLBACK`
- `RERANK_MODEL`

Recommended approach:

- use `qdrant` for lower latency on large corpora;
- keep `postgres` as fallback and source of truth;
- never delete canonical embeddings from Postgres;
- benchmark with representative datasets before changing ranking weights.

## 12. Integration

Memory Hub can be consumed in three ways:

- **REST**, the universal option. See [API](/API) and [OpenAPI](/OPENAPI).
- **TypeScript SDK**. See [SDK](/SDK).
- **MCP**, for MCP-compatible clients. See [MCP](/MCP).

## 13. Key files for developers

API (`plugin/src/`): `index.ts`, `auth.ts`, `db.ts` (`withScope()`), `api/search.ts`, `api/context.ts`, `api/memories.ts`, `api/documents.ts`, `api/conversations.ts`, `api/admin.ts`, `qdrant.ts`, `metrics.ts`.

Worker (`worker/src/`): `index.ts`, `ollama.ts` (OpenAI-compatible client), `qdrant.ts`, `jobs/sync-qdrant.ts`, `jobs/embed-chunks.ts`, `jobs/reembed.ts`, `jobs/classify-memory.ts`, `jobs/detect-conflict.ts`.

SQL (`sql/`): numbered migrations applied in order by `scripts/migrate.sh`. The base schema, RLS policies, halfvec, Qdrant sync triggers and the API database role each live in their own migration.

## 14. Non-goals

Memory Hub does not try to be:

- a full agent runtime;
- a general-purpose vector database;
- a workflow engine such as LangGraph;
- a distributed document search engine such as Vespa.

Its job is narrower: **to be a persistent, searchable, governable and observable memory layer for agents**.
