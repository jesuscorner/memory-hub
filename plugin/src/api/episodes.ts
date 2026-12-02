// src/api/episodes.ts — read API over the episodic graph (episodes table, sql/015).
//
// Isolation is enforced twice: every query runs inside withScope (RLS policy
// episodes_rw, sql/029) and also filters by the caller's workspace explicitly,
// so a missing policy can never turn into a cross-tenant read again.
import { withScope, type Scope } from "../db.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? Math.trunc(v) : typeof v === "string" ? Number.parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
}

export async function listEpisodes(scope: Scope, limit: unknown = 20, offset: unknown = 0) {
  const lim = clampInt(limit, 20, 1, 100);
  const off = clampInt(offset, 0, 0, 1_000_000);
  const rows = await withScope(scope, (tx) => tx`
    SELECT id::text, agent_id AS title, summary, episode_type AS source,
           importance, metadata, started_at::text, ended_at::text, created_at::text
    FROM episodes
    WHERE workspace_id = ${scope.workspaceId}
    ORDER BY started_at DESC
    LIMIT ${lim} OFFSET ${off}
  `);
  return { status: 200, body: { episodes: rows } };
}

export async function getEpisode(scope: Scope, id: string) {
  if (!UUID_RE.test(id)) return { status: 404, body: { error: "episode not found" } };
  const rows = await withScope(scope, (tx) => tx`
    SELECT id::text, agent_id AS title, summary, episode_type AS source,
           importance, metadata, started_at::text, ended_at::text, created_at::text,
           conversation_id::text
    FROM episodes
    WHERE id = ${id}::uuid AND workspace_id = ${scope.workspaceId}
  `);
  if (rows.length === 0) return { status: 404, body: { error: "episode not found" } };
  return { status: 200, body: rows[0] };
}

export async function searchEpisodes(scope: Scope, query: unknown, limit: unknown = 10) {
  if (typeof query !== "string" || !query.trim()) return { status: 400, body: { error: "query is required" } };
  const lim = clampInt(limit, 10, 1, 100);
  const q = query.slice(0, 1000);
  const rows = await withScope(scope, (tx) => tx`
    SELECT id::text, agent_id AS title, summary, episode_type AS source,
           started_at::text, importance,
           ts_rank(to_tsvector('simple', COALESCE(summary,'')), plainto_tsquery('simple', ${q})) AS rank
    FROM episodes
    WHERE workspace_id = ${scope.workspaceId}
      AND to_tsvector('simple', COALESCE(summary,'')) @@ plainto_tsquery('simple', ${q})
    ORDER BY rank DESC LIMIT ${lim}
  `);
  return { status: 200, body: { episodes: rows } };
}
