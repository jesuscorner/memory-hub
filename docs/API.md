# Memory Hub API guide

The authoritative contract is [openapi.yaml](https://github.com/jesuscorner/memory-hub/blob/main/docs/openapi.yaml) (see [OpenAPI](/OPENAPI)).

This page is a readable guide for operators and integrators. For client generation or strict validation, use `docs/openapi.yaml`.

## Base URL

Locally, by default: `http://127.0.0.1:7780`

## Authentication and headers

Authenticated routes require:

- `Authorization: Bearer <token>`
- `X-Workspace-Id: <workspace>` (optional on `/admin/*` and `/audit`, which act on the admin's whole tenant)

Optional:

- `X-Agent-Id: <agent>`

Workspace rules: the workspace must belong to the token's tenant; non-admin users must be members of it; a workspace-bound token only works for its workspace. Members with the role `reader` may only read: `GET` routes plus `POST /search`, `/memories/search`, `/context/pack`, `/episodes/search`, `/topics/search`, `/datasets/:id/query` and `/scan/pii`; every other write returns `403`.

Visibility: memory `scope` (`private`, `shared`, `workspace`, `public`) applies to memories; documents are private to their uploader or workspace-visible. Conversations, turns, episodes, entities, topic clusters, dossiers and topic summaries are visible to every member of the workspace. The worker builds topics, dossiers, entities and topic summaries only from `workspace` and `public` memories.

Agent rules:

| Token | `X-Agent-Id` |
|---|---|
| bound to an agent | must equal the bound agent, or be omitted (the bound agent is used) |
| unbound, non-admin | optional, defaults to `default`; acting as an agent flagged `is_main`, or as another user's `user:<id>`, returns `403` |
| admin | any agent |

Agent-private memory isolation is a security boundary only with agent-bound tokens. See [Multi-agent](/MULTI-AGENT) and the [Security model section of the README](https://github.com/jesuscorner/memory-hub#security-model).

Unauthenticated routes:

- `GET /livez`
- `GET /readyz`
- `GET /healthz`
- `GET /metrics` (takes `METRICS_TOKEN` instead of an API token)

## Errors and rate limits

- Errors return `{"error":"<message>"}` with an appropriate status code.
- `500` responses return `{"error":"internal error","request_id":"..."}`. Details are only written to the server logs; use the `request_id` to find them.
- Rate limiting is applied in memory per authenticated token. Exceeding it returns `429` with a `Retry-After` header. Repeated failed authentication from the same client IP is also limited.

## Health and observability

### `GET /livez`

Process liveness only.

### `GET /readyz`

Readiness for load balancers and orchestrators. Checks database connectivity.

### `GET /healthz`

Aggregated status, including:

- `ok`
- `db`
- `embed_api`
- `vector_backend`
- `qdrant`

### `GET /metrics`

Prometheus metrics in text format. Requires `Authorization: Bearer $METRICS_TOKEN` and answers 401 without it, also when the variable is not set (closed by default). It exposes per-workspace and per-agent counts as labels, so keep it on a private network.

## Memories

### `POST /memories`

Creates a memory, or deduplicates it by `(workspace_id, content_hash)`.

Typical body:

```json
{
  "content": "User prefers concise answers.",
  "type": "preference",
  "category": "style",
  "scope": "workspace",
  "tags": ["ux", "agent"],
  "importance": 0.8,
  "confidence": 0.9,
  "project_id": "proj-1",
  "session_id": "sess-1"
}
```

`scope` defaults to `workspace`.

Response:

```json
{
  "id": "...uuid...",
  "created": true,
  "deduped": false
}
```

### `GET /memories`

Paginated list: `{"total": n, "limit": n, "offset": n, "results": [ ... ]}`. Common filters:

- `limit`
- `offset`
- `status`
- `type`
- `category`
- `origin`
- `scope`
- `since`
- `min_importance`
- `pinned`
- `project_id`

### `GET /memories/:id`

A single memory.

### `PATCH /memories/:id`

Partial update, for example `status`, `importance`, `pinned` or `tags`. Changing `truth_status` is admin-only (`403` otherwise), like `POST /memories/:id/review`.

### `DELETE /memories/:id`

Soft delete by default (status `deleted`). With `hard=true` the row and its embeddings, tags and relations are removed. `reason` is recorded in the audit log. Always answers `204`.

### `POST /memories/search`

Searches memories only. Same base semantics as `POST /search`, but returns:

```json
{ "results": [ ... ] }
```

### `POST /memories/:id/supersede`

Marks a memory as replaced by another existing memory.

```json
{
  "by_id": "...uuid...",
  "reason": "Newer version confirmed by the user"
}
```

Response:

```json
{
  "id": "...uuid...",
  "superseded_by": "...uuid..."
}
```

### `POST /memories/:id/resolve`

Resolves a memory in `conflict_pending`.

```json
{
  "decision": "keep_new",
  "reason": "The new memory is correct"
}
```

Valid `decision` values: `keep_new`, `keep_old`, `keep_both`.

Typical response:

```json
{
  "id": "...uuid...",
  "decision": "keep_new",
  "other_id": "...uuid..."
}
```

### Other memory routes

`POST /memories/:id/feedback`, `GET /memories/conflicts` and `POST /memories/conflicts/auto-resolve` support feedback scoring and conflict review. Their request shapes are defined in `plugin/src/api/`.

Admin-only:

- `POST /memories/:id/review` with `{"truth_status": "verified" | "questionable" | "incorrect" | "outdated" | "unreviewed", "review_note": "..."}` records the review verdict.
- `POST /memories/:id/override` with `{"content": "...", "reason": "..."}` supersedes the memory with a verified copy holding the new content. The content goes through the PII scanner (secrets that must be blocked return `400`, other findings are redacted) and the action is audited.

Writing content that matches a memory you cannot see never collides with it: private and shared memories are deduplicated per owning agent, workspace and public ones per workspace. A `409` from `POST /memories` therefore only concerns a memory your agent can read (same text in a different project or scope).

## Documents

### `POST /documents`

Two modes:

1. `multipart/form-data` with a `file` field;
2. JSON:

```json
{
  "filename": "notes.txt",
  "content_b64": "...base64...",
  "mime_type": "text/plain",
  "scope": "workspace"
}
```

The document is stored and the asynchronous pipeline is enqueued.

### `GET /documents`

Paginated list.

### `GET /documents/:id`

Metadata and pipeline status.

### `GET /documents/:id/blob`

Downloads the original blob.

### `GET /documents/:id/chunks`

Chunks generated for the document.

### `DELETE /documents/:id`

Soft delete by default; `hard=true` and `reason` are accepted as query parameters. Blobs are stored per tenant and workspace, so a hard delete only removes the caller's own file.

## Conversations

### `POST /conversations`

```json
{
  "title": "Support chat",
  "session_id": "sess-123",
  "project_id": "proj-123"
}
```

### `POST /conversations/:id/turns`

```json
{
  "role": "user",
  "content": "I need help with the deployment",
  "event_id": "msg-7f3c"
}
```

One idempotency key is required: `event_id` (preferred: any stable id of the message; the server assigns the next `turn_index`, and a retry with the same `event_id` returns `200` with `duplicate: true`) or a legacy `turn_index`. Optional: `tool_name`, `tool_payload`, `tokens_in`, `tokens_out`, `model`. Reusing a key with different content returns `409`. The TypeScript SDK generates an `event_id` when none is given.

### `GET /conversations/:id/turns`

Lists turns.

### `POST /conversations/:id/close`

Closes the conversation and enqueues summarization and memory extraction.

## Hybrid search

### `POST /search`

Main route for hybrid search over memories and chunks.

```json
{
  "query": "deployment rollback",
  "k": 10,
  "include_memories": true,
  "include_documents": true,
  "rerank": false
}
```

Filters and tuning knobs:

- `project_id`
- `session_id`
- `min_importance`
- `min_confidence`
- `origins[]`
- `types[]`
- `memory_class[]`
- `scopes[]`
- `tags[]`
- `max_age_days`
- `min_score`
- `mmr_lambda`
- `recency_half_life_days`
- `weight_fts`
- `weight_vec`
- `pinned_first`

Response:

```json
{
  "memories": [ ... ],
  "chunks": [ ... ]
}
```

## Context packing

### `POST /context/pack`

Builds a token-budgeted context bundle.

```json
{
  "query": "how to deploy",
  "token_budget": 2000,
  "k": 40,
  "rerank": true,
  "merge_chunks": true
}
```

Response:

```json
{
  "query": "how to deploy",
  "tokens_used": 812,
  "tokens_budget": 2000,
  "items_dropped": 4,
  "k_returned": 7,
  "generated_at": "...",
  "items": [ ... ]
}
```

## Topics and episodes

- `GET /topics`, `GET /topics/:id`, `POST /topics/search`, `POST /topics/:id/contrast` — topic clusters built by the worker.
- `GET /episodes`, `GET /episodes/:id`, `POST /episodes/search` — episodic memory.

## Tabular datasets

- `POST /datasets` — create a dataset with `name`, `description` and `schema`.
- `GET /datasets` — list datasets.
- `GET /datasets/:id` — dataset details.
- `POST /datasets/:id/rows` — insert rows.
- `POST /datasets/:id/query` — query rows; see `openapi.yaml` for the body.
- `DELETE /datasets/:id` — delete the dataset.

## Admin

All admin routes require an admin token and act only inside the caller's tenant. An admin token bound to a workspace acts only inside that workspace: it cannot create users or workspaces, manage other workspaces, or mint a token that is not bound to its workspace (and to its agent, if it is agent-bound).

### `POST /admin/users`

Creates a user: `id` (required), `email`, `display_name`, `is_admin`.

### `POST /admin/workspaces`

Creates a workspace: `id`, `name`, `owner_id` (required), plus optional `agent_id` / `agent_name` for its first agent (defaults to `main`).

### `POST /admin/workspaces/:id/members`

Adds a member: `user_id` (required), `role` (`owner`, `member` or `reader`; default `member`).

### `POST /admin/agents`

Registers an agent: `id`, `workspace_id`, `name` (required), `is_main` (optional).

### `POST /admin/tokens`

Mints an API token.

```json
{
  "name": "research-agent",
  "user_id": "alice",
  "is_admin": false,
  "workspace_id": "default-ws",
  "agent_id": "research",
  "expires_at": "2027-01-01T00:00:00Z"
}
```

Only `name` is needed; `user_id` defaults to the caller. Response: `{"id": "...", "token": "mh_..."}`. The token value is shown only once. A minted token is never broader than the caller: a workspace- or agent-bound caller can only mint tokens with the same binding, and a caller whose token expires must set `expires_at` no later than its own expiry. `expires_at` must be in the future (`400` otherwise).

### `DELETE /admin/tokens/:id`

Revokes a token.

### Jobs

- `GET /admin/jobs` — jobs, with optional `status`, `workspace`, `limit`, `offset`.
- `GET /admin/jobs/failed` — failed jobs (with payload), optional `workspace`.
- `POST /admin/jobs/requeue` — requeue failed jobs (`{"ids": [...]}`, or all failed jobs when omitted).
- `GET /admin/jobs/stats` — counts by kind and status.

These routes only see and modify jobs of the caller's tenant. Jobs without a tenant (global housekeeping) are operator-only, through `psql` or metrics.

## Audit

### `GET /audit`

Audit events of the caller's tenant (admin only). Query parameters:

- `workspace`
- `since` (ISO 8601 timestamp)
- `limit` (default 100, maximum 1000)

Response: `{"entries": [...]}`.

## Common status codes

- `200` OK
- `201` Created
- `204` No Content
- `400` Bad Request
- `401` Unauthorized
- `403` Forbidden
- `404` Not Found
- `409` Conflict
- `429` Too Many Requests
- `500` Internal Server Error
- `503` Degraded / not ready

## Recommended approach

For new integrations:

1. read this page to understand the semantics;
2. use `docs/openapi.yaml` for clients and validation;
3. use the TypeScript SDK or the MCP server where they fit.
