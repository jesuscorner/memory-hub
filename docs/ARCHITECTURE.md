# Memory Hub architecture

This page explains the internal design. For concepts, flows and the data model, start with the [system guide](/SYSTEM).

## Principles

1. **Postgres is the canonical source of truth.**
2. **Hybrid search is resolved in the API** so semantics and filters stay consistent whatever the vector backend.
3. **Qdrant is an optional accelerator**, never a replacement for the canonical model.
4. **The database enforces tenant isolation.** The API runs as a role without ownership or RLS bypass, so a missing `WHERE` clause in application code cannot leak another tenant's rows.

## Diagram

```text
              ┌──────────────────────────────────────────────┐
              │            plugin-host (Bun, :7780)          │
   HTTP ──▶   │ /memories /documents /search /context/pack   │
              │ /conversations /datasets /admin /audit       │
              │ /livez /readyz /healthz /metrics             │
              └──────────────┬──────────────────┬────────────┘
                             │ role:            │
                             │ memory_hub_api   └────────────► Prometheus/Grafana
                             │ (RLS enforced)
                   ┌─────────▼──────────┐
                   │ Postgres + pgvector│
                   │ canonical SoT      │
                   │ exact vec + halfvec│
                   │ jobs + audit + RLS │
                   └─────────┬──────────┘
                             │
                  sync_qdrant│    hydrate / re-rank / fallback
                             │
                       ┌─────▼─────┐
                       │  Qdrant   │
                       │ vector    │
                       │ recall    │
                       └───────────┘

              ┌─────────────────────────────┐
              │  worker (Bun, :7781)        │  role: memhub (owner)
              │  extract · chunk · embed    │
              │  classify · conflict · decay│
              │  reembed · topics · sync    │
              └──────────────┬──────────────┘
                             │
                       ┌─────▼─────┐   ┌──────────────────────┐
                       │   Tika    │   │ OpenAI-compatible API│
                       │ text ext. │   │ embed / LLM / rerank │
                       └───────────┘   └──────────────────────┘
```

## Components

### `plugin-host`

Owns the public API and the control plane:

- Bearer authentication and scope resolution;
- CRUD and search;
- context packing;
- health, readiness and metrics.

It keeps no durable state of its own (only in-memory rate-limit counters and caches), so it can scale horizontally as long as replicas share the same database and auxiliary services. With several replicas, rate limits apply per replica.

### `worker`

Owns the asynchronous plane:

- document ingestion;
- embeddings and re-embedding;
- classification and extraction;
- decay/TTL;
- topic clustering;
- syncing embeddings to Qdrant.

It consumes `ingestion_jobs` with `FOR UPDATE SKIP LOCKED`. As a trusted background service it connects as the `memhub` owner role.

### `postgres + pgvector`

Stores canonical entities, exact embeddings, the `halfvec` slice for local ANN, jobs and heartbeats, the audit log and Qdrant sync state. Even when Qdrant is enabled, Postgres keeps the canonical embedding and the operational history.

### `qdrant`

Its role is strictly to serve **vector recall** fast. It does not replace Postgres for final filters, RRF, exact re-ranking, snippets, recency decay, MMR, authentication/tenancy or auditing.

### `tika`

Normalizes documents to plain text so the worker can chunk and enrich them.

### Embedding and re-rank endpoints

Configured through environment variables. Embeddings, generation and re-ranking go to OpenAI-compatible endpoints (OpenAI, OpenRouter, Ollama, and similar); re-ranking is optional.

## Isolation model

### Request scope

`authenticate()` in `plugin/src/auth.ts` resolves:

- the token: `BOOTSTRAP_ADMIN_TOKEN` or a SHA-256 hash lookup in `api_tokens`;
- the workspace from `X-Workspace-Id` (required), which must belong to the token's tenant, must match a workspace-bound token, and requires membership for non-admin users;
- the agent from `X-Agent-Id`, subject to the token's agent binding (see [Multi-agent](/MULTI-AGENT)).

Every query then runs through `withScope()`, which opens a transaction and sets the tenant, user, workspace and agent as `app.*` settings with `SET LOCAL`. RLS policies read those settings.

### Database roles

| Role | Used by | Properties |
|---|---|---|
| `memhub` | migrations, worker | owner of the schema |
| `memory_hub_api` | API (`plugin-host`) | `LOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, not a table owner |

`scripts/migrate.sh` sets the API role's password from `MEMHUB_API_DB_PASSWORD`.

### Table classes

- **Tenant data, protected by RLS**: memories, documents (+ chunks, embeddings, facts), conversations and turns, memory relations, tabular datasets and rows, episodes, entities (+ mentions, relations), memory summaries, memory feedback, topic clusters, ingestion jobs (by tenant) and the audit log (tenant admins only).
- **Identity tables, service-only**: tenants, users, workspaces, workspace members, agents, agent grants and API tokens. Authentication reads them before a scope exists; the code always filters them by tenant. `tenant_quotas` is not granted to the API role.
- **Benchmark tables** (`benchmark_*`): used only by evaluation and the worker.

The full security model is in the [README](https://github.com/jesuscorner/memory-hub#security-model).

## Write paths

### Memories

```text
POST /memories
   └─> authenticate + withScope
   └─> embed(content)
   └─> UPSERT memory (content_hash)
   └─> write memory_embeddings
   └─> SQL triggers enqueue sync_qdrant, classify_memory, detect_conflict
   └─> audit
```

### Documents

```text
POST /documents
   └─> persist blob + metadata
   └─> enqueue extract_text
         └─> chunk
         └─> embed_chunks
         └─> embed_doc
         └─> extract_facts
         └─> auto_link
         └─> sync_qdrant (through embedding triggers)
```

### Conversations

```text
POST /conversations/:id/turns
   └─> persist turn
POST /conversations/:id/close
   └─> enqueue summarize_conversation / extract_memories_from_turns
```

## Search path

The search core implements:

1. full-text search in Postgres;
2. vector recall;
3. candidate hydration;
4. Reciprocal Rank Fusion;
5. optional pinned-first ordering;
6. recency decay;
7. MMR;
8. minimum-score filter;
9. optional LLM re-ranking.

### `postgres` backend

Two-stage recall:

1. HNSW over `embedding_small :: halfvec(1024)`;
2. exact re-ordering with the full `embedding` in SQL.

Benefit: simplicity and a single database.

### `qdrant` backend

1. Qdrant returns candidate IDs.
2. The API hydrates those IDs from Postgres under the request's RLS scope.
3. Postgres re-orders with the exact embedding and applies final filters.

Benefit: lower latency without changing semantics.

### Fallback

If `VECTOR_BACKEND=qdrant` and recall fails, `VECTOR_FALLBACK=postgres` falls back to pgvector automatically and increments `memhub_vector_fallback_total`. Search stays available during a Qdrant incident.

## Postgres to Qdrant sync

The integration is **dual-index**.

- Synced tables: `memory_embeddings`, `document_chunk_embeddings`.
- Sync metadata: `qdrant_synced_at`, `qdrant_point_id`, `qdrant_sync_error`.
- SQL triggers enqueue `sync_qdrant` on embedding INSERT, on UPDATE of the vector, model or dimension, and on DELETE.

`worker/src/jobs/sync-qdrant.ts`:

- reads the canonical embedding from Postgres;
- creates the collection if needed;
- upserts or deletes in Qdrant;
- clears the error on success, or records `qdrant_sync_error` on failure;
- updates metrics.

Operational scripts: `scripts/qdrant-backfill.sh`, `scripts/qdrant-status.sh`, `scripts/bench-vector.sh`. See the [Qdrant recovery runbook](/runbooks/qdrant-recovery).

## Worker robustness

- timeout per job kind;
- periodic heartbeat;
- reaper for `running` jobs without a fresh heartbeat;
- fairness that reserves slots for short jobs;
- exponential backoff on retries;
- `max_lifetime` and `prepare=false` in postgres.js to avoid problems with long-lived connections and transactions.

See the [failed jobs runbook](/runbooks/jobs-failed).

## Health and metrics

- API: `/livez`, `/readyz`, `/healthz` (also reports `vector_backend` and `qdrant`), `/metrics`.
- Worker: `/healthz` and `/metrics` on internal port `7781`.

Metric names and example queries are in [Observability](/OBSERVABILITY).

## Scaling

- **API**: horizontally, behind a load balancer.
- **Worker**: by concurrency (`WORKER_CONCURRENCY`) and/or replicas; `SKIP LOCKED` keeps a job from being claimed twice.
- **Postgres**: the deliberate bottleneck, in exchange for consistency, isolation and auditability.
- **Qdrant**: scales vector recall without moving business semantics out of Memory Hub.

## Navigating the code

- API / control plane (`plugin/src/`): `index.ts`, `auth.ts`, `db.ts`, `api/search.ts`, `api/context.ts`, `api/memories.ts`, `api/documents.ts`, `api/conversations.ts`, `api/admin.ts`, `ratelimit.ts`, `qdrant.ts`, `metrics.ts`.
- Worker / async plane (`worker/src/`): `index.ts`, `ollama.ts`, `qdrant.ts`, `jobs/sync-qdrant.ts`, `jobs/embed-chunks.ts`, `jobs/reembed.ts`, `jobs/classify-memory.ts`, `jobs/detect-conflict.ts`.
- SQL / storage (`sql/`): numbered migrations (`NNN_description.sql`), applied once each, in order, by `scripts/migrate.sh`.

## Summary

- Postgres is the centre of the data model and enforces tenant isolation.
- Qdrant accelerates vector recall.
- Business logic and public semantics stay in Memory Hub.
- Fallback to pgvector keeps search available.
- Metrics and operational scripts make the system operable without guesswork.
