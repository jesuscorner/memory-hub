# Memory Hub operations guide

This guide covers installation, deployment, maintenance, observability, backups, migrations and benchmarking.

## 1. Requirements

Software:

- Docker with the `docker compose` plugin
- Bash
- `curl`
- `openssl`
- `rsync` for full blob backups

Stack services:

- `postgres`
- `plugin-host` (API)
- `worker`
- `tika`
- `mcp-server`
- optional: `qdrant` (profile `qdrant`), `prometheus`, `grafana`, `postgres-exporter` (profile `observability`), a fake embedding server (profile `fake-embed`)

## 2. Installation

The recommended path is:

```bash
./scripts/install.sh
```

It:

1. creates `.env` from `.env.example` if it does not exist;
2. fills secrets with random values;
3. builds the local images;
4. starts Postgres alone and applies migrations with `./scripts/migrate.sh` (which waits for TCP readiness);
5. starts the rest of the stack and waits for `plugin-host`;
6. mints an API token for the MCP server (bound to agent `mcp` in workspace `default-ws`), stores it in `.env` as `MEMORY_HUB_MCP_TOKEN` and starts the `mcp-server` (profile `mcp`).

Add `--fake-embed` to run without an embedding model (dev only), `--qdrant` or
`--observability` for the optional profiles, `--no-pull` to skip image pulls.

Initial check:

```bash
curl http://127.0.0.1:7780/readyz
./scripts/smoke-test.sh
```

`readyz` should return `200` and the smoke test should report no failures.

The base `docker-compose.yml` is self-contained and does not need an external Docker network. All published ports bind to `127.0.0.1`. To expose `plugin-host` behind a reverse proxy, use `docker-compose.override.example.yml` as a template (see [section 4](#_4-stack-lifecycle)).

## 3. Configuration

The full reference is `.env.example`. The most important variables:

### Database and authentication

- `POSTGRES_PASSWORD` — password of the `memhub` owner role (migrations and worker).
- `MEMHUB_API_DB_PASSWORD` — password of the `memory_hub_api` role the API connects as. `./scripts/migrate.sh` applies it.
- `BOOTSTRAP_ADMIN_TOKEN` — admin token for tenant `default`, user `system`. Use it to provision users, workspaces and tokens; keep it out of agents.

### MCP server

- `MEMORY_HUB_MCP_TOKEN` — minted token the MCP server uses to call the API (set by `install.sh`).
- `MCP_HTTP_TOKEN` — Bearer token required by the Streamable HTTP transport.
- `MCP_ALLOWED_ORIGINS` — comma-separated list of allowed `Origin` values; empty rejects any request carrying an `Origin` header.

### Metrics

- `METRICS_TOKEN` — required by `/metrics` (`Authorization: Bearer $METRICS_TOKEN`); without it `/metrics` answers 401. `scripts/install.sh` generates it and Compose refuses to start without it.

### Embeddings and LLM

- `EMBED_OPENAI_BASE_URL`, `EMBED_OPENAI_API_KEY`
- `EMBED_MODEL`, `EMBED_DIM`, `EMBED_BACKEND`, `EMBED_BATCH_SIZE`
- `OPENAI_BASE_URL`, `OPENAI_API_KEY`
- `GENERATE_BACKEND`, `GENERATE_OPENAI_BASE_URL`, `GENERATE_OPENAI_API_KEY`, `OPENAI_CHAT_MODEL`
- `CLASSIFIER_MODEL`, `EXTRACTOR_MODEL`
- `RERANK_MODEL`, `RERANK_MODE`, `RERANK_TOP_N`

All endpoints are OpenAI-compatible (OpenAI, OpenRouter, Ollama's `/v1` API, and similar).

### Worker

- `WORKER_CONCURRENCY`
- `REEMBED_BATCH`
- `WORKER_METRICS_PORT`

### Vector backend

- `VECTOR_BACKEND=postgres|qdrant`
- `VECTOR_FALLBACK=postgres|none`
- `QDRANT_SYNC_ENABLED=true|false`
- `QDRANT_URL`, `QDRANT_API_KEY`
- `QDRANT_COLLECTION_MEMORIES`, `QDRANT_COLLECTION_CHUNKS`

### Observability

- `GRAFANA_ADMIN_PASSWORD`

### Recommended production settings

By default the stack runs on Postgres + pgvector only. For large corpora or low latency, enable Qdrant (profile `qdrant`) as the recall index:

```bash
VECTOR_BACKEND=qdrant
VECTOR_FALLBACK=postgres
QDRANT_SYNC_ENABLED=true
```

## 4. Stack lifecycle

### Reverse proxy (optional)

1. Copy `docker-compose.override.example.yml` to `docker-compose.override.yml`.
2. Replace the external network name with your own.
3. Recreate `plugin-host`.

This keeps the repository portable and leaves network integration to the environment where it runs. Put TLS in front of the API and keep `/metrics` off the public route.

### Common commands

```bash
docker compose up -d                                  # start
docker compose build plugin-host worker               # rebuild after changes
docker compose up -d plugin-host worker
docker compose stop                                   # stop
docker compose ps                                     # status
docker compose logs --tail=200 plugin-host worker     # logs
```

Services have no fixed container names. To run a command inside a service, use `docker compose exec`, for example:

```bash
docker compose exec -T postgres psql -U memhub -d memhub
```

## 5. Migrations

`./scripts/migrate.sh` is the only migration path; Postgres does not run anything from `sql/` at first boot. The script:

1. waits for Postgres over TCP on `127.0.0.1` inside the container;
2. applies each `sql/NNN_*.sql` file once, in numeric order, recording it in `schema_migrations`. All files run in one session under an advisory lock; each file runs in its own transaction together with its `schema_migrations` row, so a failing file leaves nothing behind, and each file is re-checked inside the locked session so concurrent runs never apply it twice;
3. sets the password of the `memory_hub_api` role from `MEMHUB_API_DB_PASSWORD`.

Migration files must not contain `BEGIN`/`COMMIT` or statements that cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`, `VACUUM`). A value added with `ALTER TYPE ... ADD VALUE` cannot be used in the same file. The script runs on Linux and macOS (bash 3.2, `sha256sum` or `shasum`).

```bash
./scripts/migrate.sh
```

Migration file prefixes are unique. Never edit a migration that has been applied; ship a new one instead.

Quick check:

```bash
docker compose exec -T postgres psql -U memhub -d memhub \
  -c "SELECT * FROM schema_migrations ORDER BY applied_at DESC LIMIT 10"
```

## 6. Tokens and tenants

`BOOTSTRAP_ADMIN_TOKEN` is an admin token for tenant `default`, user `system`. The seeded workspace is `default-ws`.

Mint a token for an agent (load the admin token from `.env` first):

```bash
export BOOTSTRAP_ADMIN_TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' .env | cut -d= -f2-)"   # from the repo root
curl -X POST http://127.0.0.1:7780/admin/tokens \
  -H "Authorization: Bearer $BOOTSTRAP_ADMIN_TOKEN" \
  -H "X-Workspace-Id: default-ws" \
  -H 'Content-Type: application/json' \
  -d '{"name":"research-agent","workspace_id":"default-ws","agent_id":"research"}'
# -> {"id":"...","token":"mh_..."}   the token is shown only once
```

Body fields: `name`, `user_id`, `is_admin`, `workspace_id`, `agent_id`, `expires_at` (all optional except `name`). Bind tokens to an agent whenever agent-private memory must be isolated; see [Multi-agent](/MULTI-AGENT).

Revoke a token with `DELETE /admin/tokens/:id`. Users, workspaces, memberships and agents are created with the other `/admin/*` routes ([API](/API#admin)).

## 7. Health and readiness

API:

- `GET /livez`
- `GET /readyz`
- `GET /healthz`
- `GET /metrics`

```bash
curl http://127.0.0.1:7780/healthz
```

Typical response:

```json
{
  "ok": true,
  "db": true,
  "embed_api": true,
  "vector_backend": "qdrant",
  "qdrant": true
}
```

The worker exposes `http://worker:7781/healthz` and `http://worker:7781/metrics` on the internal compose network.

## 8. Running with Qdrant

### Enable

In `.env`:

```bash
VECTOR_BACKEND=qdrant
VECTOR_FALLBACK=postgres
QDRANT_SYNC_ENABLED=true
```

Start Qdrant and recreate the API and worker:

```bash
docker compose --profile qdrant up -d --build qdrant plugin-host worker
```

### Initial backfill

```bash
./scripts/qdrant-backfill.sh          # all unsynced embeddings
./scripts/qdrant-backfill.sh 1000     # cap the number of queued jobs
```

### Sync status

```bash
./scripts/qdrant-status.sh
```

It reports total, synced and unsynced embeddings for memories and chunks, errors, and `sync_qdrant` jobs by status.

### Roll back to pgvector

```bash
# in .env
VECTOR_BACKEND=postgres
VECTOR_FALLBACK=postgres

docker compose up -d plugin-host
```

No data is lost: Postgres remains the source of truth.

## 9. Smoke tests, eval and benchmarks

### Smoke test

```bash
./scripts/smoke-test.sh
```

For CI or a minimal stack without a worker or embedding backend:

```bash
SMOKE_SKIP_EMBED=1 ./scripts/smoke-test.sh
```

That mode still checks health, basic CRUD, metrics, datasets and workspace isolation, but skips checks that need materialized embeddings. Alternatively, start the `fake-embed` profile to exercise the full pipeline with deterministic, lexical-only vectors (development and CI only).

### Eval harness

```bash
SEED=eval/datasets/sample-seed.jsonl WS=eval-ws bash scripts/eval.sh eval/datasets/sample.jsonl
```

Useful variables: `HUB_URL`, `TOKEN`, `WS`, `K`, `RERANK`. It prints recall@k, MRR and latency, and writes JSON to `eval/results/`. Use a throwaway workspace.

### pgvector vs Qdrant

```bash
RUNS=3 bash scripts/bench-vector.sh eval/datasets/sample.jsonl
```

It runs the eval with `VECTOR_BACKEND=postgres`, then with `VECTOR_BACKEND=qdrant`, and writes results to `eval/results/`. Compare `recall@k`, `MRR`, `avg`, `p50` and `p95` on representative datasets.

## 10. Backup and restore

### Backup

```bash
./scripts/backup.sh
```

It:

- runs `pg_dump -Fc` (gzip-compressed);
- copies `data/blobs/`;
- writes to `data/backups/snapshot-<date>/`;
- optionally mirrors to `REMOTE_BACKUP_DEST` with `rsync`;
- prunes old local snapshots.

Qdrant can be snapshotted separately with `./scripts/qdrant-backup.sh` (optionally mirrored to `QDRANT_BACKUP_DEST`), but it can always be rebuilt from Postgres.

### Restore

```bash
./scripts/restore.sh --dry-run data/backups/snapshot-YYYYMMDD-HHMMSS
./scripts/restore.sh data/backups/snapshot-YYYYMMDD-HHMMSS
```

It asks for confirmation, stops `plugin-host` and `worker`, recreates the database, runs `pg_restore`, restores blobs and restarts the services. Run `./scripts/migrate.sh` afterwards so the API role password matches `.env`. Test restores regularly.

## 11. Importing existing data

Use the API (`POST /memories`, `POST /documents`, `POST /conversations/:id/turns`) or the SDK. Importers for other memory systems are not part of this distribution.

## 12. Observability

```bash
docker compose --profile observability up -d
```

- Prometheus: `http://127.0.0.1:9092`
- Grafana: `http://127.0.0.1:3300`

Prometheus scrapes `plugin-host:7780`, `worker:7781` and `postgres-exporter:9187`. Metrics, alerts and queries are described in [Observability](/OBSERVABILITY).

`/metrics` requires `METRICS_TOKEN`, and it exposes per-workspace and per-agent counts as labels. Keep it on a private network.

## 13. Day-to-day checks

```bash
curl http://127.0.0.1:7780/readyz
curl http://127.0.0.1:7780/healthz
./scripts/qdrant-status.sh        # if Qdrant is enabled
./scripts/smoke-test.sh
```

Before deploying changes:

1. back up (`./scripts/backup.sh`) if the release adds migrations;
2. `docker compose build plugin-host worker` (if the MCP server changed: `docker compose --profile mcp build plugin-host worker mcp-server`);
3. `./scripts/migrate.sh`;
4. `docker compose up -d plugin-host worker` (recreates the containers from the new images; `build` alone keeps the old ones running). If the MCP server changed, also run `docker compose --profile mcp up -d mcp-server`;
5. `./scripts/smoke-test.sh`;
6. if retrieval changed: `bash scripts/eval.sh`;
7. if the vector backend changed: `bash scripts/bench-vector.sh ...`.

## 14. Troubleshooting

### `healthz` reports `qdrant=false`

```bash
docker compose ps qdrant
curl http://127.0.0.1:6333/readyz
```

Keep `VECTOR_FALLBACK=postgres` so search stays available. See the [Qdrant recovery runbook](/runbooks/qdrant-recovery).

### Unsynced embeddings

```bash
./scripts/qdrant-status.sh
./scripts/qdrant-backfill.sh
```

Inspect job errors:

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c \
  "SELECT id, status, error, payload FROM ingestion_jobs WHERE kind = 'sync_qdrant' ORDER BY id DESC LIMIT 20"
```

### Qdrant is healthy but search quality dropped

1. run the benchmark on the same dataset for both backends;
2. check that `memhub_vector_fallback_total` is not growing;
3. if needed, switch back to pgvector temporarily (`VECTOR_BACKEND=postgres`, then `docker compose up -d plugin-host`).

### The worker does not consume jobs

```bash
docker compose logs --tail=200 worker
docker compose exec -T postgres psql -U memhub -d memhub -c \
  "SELECT kind, status, count(*) FROM ingestion_jobs GROUP BY kind, status ORDER BY kind, status"
```

See the [failed jobs runbook](/runbooks/jobs-failed).

### A request returns 500

The response body is `{"error":"internal error","request_id":"..."}`. Search the API logs for that `request_id`:

```bash
docker compose logs plugin-host | grep <request_id>
```

### Smoke test fails after API changes

Check `/healthz`, the required auth headers, `/search` semantics and the response shapes in `openapi.yaml`.

## 15. Good practices

- Keep Postgres as the source of truth even when Qdrant serves reads.
- Never delete canonical embeddings from Postgres.
- Benchmark before claiming quality improvements.
- Back up before structural migrations.
- Keep `VECTOR_FALLBACK=postgres`, at least during transitions.
- Watch `memhub_qdrant_unsynced_embeddings` and `memhub_vector_fallback_total`.
- Give each agent its own agent-bound token; keep `BOOTSTRAP_ADMIN_TOKEN` for administration.
