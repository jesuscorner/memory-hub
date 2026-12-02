# Observability

Memory Hub exports Prometheus metrics from two places:

- `plugin-host` — API and search (`:7780/metrics`)
- `worker` — background jobs and Qdrant sync (`:7781/metrics`)

## Optional stack

```bash
docker compose --profile observability up -d
```

- Prometheus: `http://127.0.0.1:9092`
- Grafana: `http://127.0.0.1:3300` (admin password: `GRAFANA_ADMIN_PASSWORD` in `.env`)

Scraped targets: `plugin-host:7780/metrics`, `worker:7781/metrics`,
`postgres-exporter:9187`, and Prometheus itself. One dashboard is provisioned:
`observability/grafana/dashboards/memory-hub-overview.json`.

## Exposure

The API's `/metrics` requires `Authorization: Bearer $METRICS_TOKEN` and
answers 401 without it, also when `METRICS_TOKEN` is not configured.
`scripts/install.sh` generates the token; the bundled Prometheus reads it via
`credentials_file` (see `observability/README.md`). The output includes per-workspace and per-agent
memory counts as labels, so keep it on a private network. Counts are computed
by the `memhub_metrics_snapshot()` SECURITY DEFINER function, which returns
aggregates only; the API role itself cannot read across tenants.

## Most useful metrics

API and search: `memhub_http_requests_total`,
`memhub_http_request_duration_seconds`, `memhub_search_duration_seconds`,
`memhub_vector_search_duration_seconds`, `memhub_vector_search_results_total`,
`memhub_vector_fallback_total`, `memhub_search_degraded_total`,
`memhub_embed_duration_seconds`, `memhub_rerank_duration_seconds`.

Worker and sync: `memhub_worker_jobs_total`,
`memhub_worker_job_duration_seconds`, `memhub_worker_active`,
`memhub_qdrant_sync_total`, `memhub_qdrant_sync_duration_seconds`,
`memhub_qdrant_unsynced_embeddings`.

Corpus gauges (from `/metrics`): `memhub_memories`, `memhub_documents`,
`memhub_chunks`, `memhub_jobs_pending`, `memhub_jobs_failed`,
`memhub_memories_by_workspace`, `memhub_embedding_coverage_ratio`.

## Health endpoints

- plugin-host: `/livez`, `/readyz`, `/healthz`, `/metrics`
- worker: `:7781/healthz`, `:7781/metrics`

The plugin's `/healthz` reports `db`, `embed_api`, `vector_backend` and
`qdrant`; an unavailable embedding provider marks the service `degraded`
rather than down.

## Useful queries

```promql
# p95 HTTP latency
histogram_quantile(0.95, sum by (le) (rate(memhub_http_request_duration_seconds_bucket[5m])))
# p95 vector search latency by backend
histogram_quantile(0.95, sum by (le, backend, kind) (rate(memhub_vector_search_duration_seconds_bucket[5m])))
# Qdrant fallbacks
sum by (from, to, reason) (rate(memhub_vector_fallback_total[5m]))
```

Alert rules live in `observability/prometheus/rules/memhub-alerts.yml`.
See [Operations](/OPERATIONS) for runbooks.
