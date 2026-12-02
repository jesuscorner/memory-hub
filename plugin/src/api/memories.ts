// src/api/memories.ts
import type postgres from "postgres";
import { withScope, type Scope } from "../db.ts";
import { canActForAgent } from "../identity.ts";
import { memoryVisibility, memoryReadWindow, validReadWindow, type ReadWindowInput } from "../memory-access.ts";
import { audit } from "../audit.ts";
import { embed, vectorLiteral } from "../embed.ts";
import { config } from "../config.ts";
import { searchCore, type SearchBody as CoreSearchBody } from "../search/core.ts";
import { rerank } from "../rerank.ts";
import { scanContent } from "../pii-scanner.ts";
import { memoryCreate } from "../metrics.ts";

interface CreateMemoryBody {
  origin?: "user" | "agent";
  content: string;
  type?: string;
  category?: string;
  scope?: "private" | "workspace" | "shared" | "public";
  tags?: string[];
  importance?: number;
  confidence?: number;
  source_id?: string;
  source_type?: string;
  who?: string;
  why?: string;
  idempotency_key?: string;
  project_id?: string | null;
  session_id?: string | null;
  expires_at?: string | null;
  memory_class?: "fact" | "preference" | "episodic" | "procedural" | "semantic" | "instruction" | "note";
  observed_at?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  source_authority?: number;
}

/**
 * Makes soft-deleted memories visible to this transaction only, under the
 * normal agent visibility rules (policy mem_read_deleted, sql/033). Needed by
 * writes whose new row is 'deleted' or that revive a deleted row, because
 * PostgreSQL checks SELECT policies against the new row of such writes.
 */
async function includeDeleted(tx: postgres.TransactionSql) {
  await tx`SELECT set_config('app.include_deleted', 'true', true)`;
}

function sliceEmbeddingSmall(vector: number[]): number[] {
  return vector.slice(0, 1024);
}

export async function createMemory(scope: Scope, body: CreateMemoryBody) {
  if (!body.content || typeof body.content !== "string") {
    return { status: 400, body: { error: "content is required" } };
  }
  const VALID_SCOPES = new Set(["private", "workspace", "shared", "public"]);
  if (body.scope && !VALID_SCOPES.has(body.scope)) {
    return { status: 400, body: { error: "invalid scope. Must be one of: private, workspace, shared, public" } };
  }
  if (body.origin && !['user', 'agent'].includes(body.origin)) return { status: 400, body: { error: 'invalid origin' } };
  const memScope = body.scope ?? "workspace";
  const piiResult = scanContent(body.content);
  if (!piiResult.safe && piiResult.blocked_reason) {
    return { status: 400, body: { error: piiResult.blocked_reason, findings: piiResult.findings } };
  }
  const safeContent = piiResult.redacted_content || body.content;
  const vector = await embed(body.content);

  const result = await withScope(scope, async (tx) => {
    await includeDeleted(tx); // the upsert may revive a soft-deleted memory (sql/033)
    // Upsert on (workspace_id, dedup_owner, content_hash); the trigger computes
    // content_hash and dedup_owner is the owning agent for private/shared
    // memories (sql/031), so a write never collides with a memory the caller's
    // agent cannot see.
    const inserted = await tx<Array<{ id: string; created: boolean }>>`
      WITH new_row AS (
        INSERT INTO memories (
          tenant_id, workspace_id, agent_id, scope, type, category, content,
          origin, source_id, source_type, who, why,
          confidence, importance, idempotency_key,
          embedding_model, updated_by,
          project_id, session_id, expires_at,
          memory_class, observed_at, valid_from, valid_until, source_authority
        ) VALUES (
          ${scope.tenantId}, ${scope.workspaceId}, ${scope.agentId}, ${memScope},
          ${body.type ?? "note"}, ${body.category ?? null}, ${safeContent},
          ${body.origin ?? 'user'}::memory_origin, ${body.source_id ?? null}, ${body.source_type ?? null},
          ${body.who ?? scope.userId}, ${body.why ?? null},
          ${body.confidence ?? 0.5}, ${body.importance ?? 0.5},
          ${body.idempotency_key ?? null},
          ${vector ? config.embedModel : null}, ${scope.userId},
          ${body.project_id ?? scope.projectId ?? null}, ${body.session_id ?? scope.sessionId ?? null},
          ${body.expires_at ?? null},
          ${body.memory_class ?? "note"}, ${body.observed_at ?? new Date().toISOString()}, ${body.valid_from ?? null}, ${body.valid_until ?? null},
          ${body.source_authority ?? 0.5}
        )
        ON CONFLICT (workspace_id, dedup_owner, content_hash) DO UPDATE
          SET access_count = memories.access_count + 1,
              last_accessed = now(),
              status = CASE
                WHEN memories.status = 'deleted' THEN 'active'::memory_status
                ELSE memories.status
              END,
              updated_at = now(),
              updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
        WHERE memories.project_id IS NOT DISTINCT FROM ${body.project_id ?? scope.projectId ?? null}
          AND memories.scope = ${memScope}::memory_scope
        RETURNING id, (xmax = 0) AS created
      )
      SELECT id::text, created FROM new_row
    `;
    const row = inserted[0];
    if (!row) return null;

    if (vector) {
      const vectorSmall = sliceEmbeddingSmall(vector);
      await tx`
        INSERT INTO memory_embeddings (memory_id, model, dim, embedding, embedding_small)
        VALUES (
          ${row.id},
          ${config.embedModel},
          ${config.embedDim},
          ${vectorLiteral(vector)}::vector,
          ${vectorLiteral(vectorSmall)}::halfvec(1024)
        )
        ON CONFLICT (memory_id) DO UPDATE
          SET model = EXCLUDED.model,
              embedding = EXCLUDED.embedding,
              embedding_small = EXCLUDED.embedding_small,
              created_at = now()
      `;
    }

    if (body.tags && body.tags.length > 0) {
      for (const t of body.tags) {
        await tx`
          INSERT INTO memory_tags (memory_id, tag) VALUES (${row.id}, ${t})
          ON CONFLICT DO NOTHING
        `;
      }
    }

    if (row.created) {
      await audit(tx, scope, "memory.create", "memory", row.id, {
        type: body.type,
        scope: memScope,
      });
    }

    return row;
  });

  if (!result) return { status: 409, body: { error: 'memory content conflicts with a different context', code: 'ERR_MEMORY_CONTEXT_COLLISION' } };
  memoryCreate.inc({ result: result.created ? "created" : "deduped" });
  return { status: result.created ? 201 : 200, body: { id: result.id, created: result.created, deduped: !result.created } };
}

export async function getMemory(scope: Scope, id: string) {
  const result = await withScope(scope, async (tx) => {
    const rows = await tx`
      SELECT
             m.id::text, m.tenant_id, m.workspace_id, m.agent_id,
             m.scope::text, m.type, m.category, m.memory_class::text,
             m.content, m.confidence, m.importance,
             m.status::text, m.truth_status::text, m.pinned,
             m.origin::text, m.source_id, m.source_type, m.who, m.why,
              m.project_id, m.session_id, m.expires_at,
              m.observed_at, m.valid_from, m.valid_until, m.source_authority,
             m.last_accessed, m.access_count, m.version, m.vector_clock,
             m.superseded_by::text, m.conflict_with::text, m.resolution_reason,
             m.manual_override, m.embedding_model, m.extractor_model,
             m.created_at, m.updated_at, m.updated_by,
             m.reviewed_at, m.reviewed_by, m.review_note,
             (SELECT array_agg(tag ORDER BY tag) FROM memory_tags WHERE memory_id = m.id) AS tags,
             EXISTS (SELECT 1 FROM memory_embeddings me WHERE me.memory_id = m.id) AS embedded,
             (SELECT count(*)::int FROM memory_relations mr WHERE mr.src_memory = m.id OR mr.dst_memory = m.id) AS relation_count,
             jsonb_build_object('id', w.id, 'name', w.name, 'tenant_id', w.tenant_id, 'owner_id', w.owner_id) AS workspace,
             jsonb_build_object('id', a.id, 'name', a.name, 'is_main', a.is_main) AS owner_agent,
             CASE WHEN u.id IS NULL THEN NULL ELSE jsonb_build_object('id', u.id, 'email', u.email, 'display_name', u.display_name, 'is_admin', u.is_admin) END AS generated_by_user,
             CASE WHEN uu.id IS NULL THEN NULL ELSE jsonb_build_object('id', uu.id, 'email', uu.email, 'display_name', uu.display_name, 'is_admin', uu.is_admin) END AS updated_by_user,
             CASE WHEN ru.id IS NULL THEN NULL ELSE jsonb_build_object('id', ru.id, 'email', ru.email, 'display_name', ru.display_name, 'is_admin', ru.is_admin) END AS reviewed_by_user,
             CASE
               WHEN m.scope = 'private'::memory_scope THEN jsonb_build_object(
                 'kind', 'private',
                 'label', 'Owner agent only',
                 'agents', jsonb_build_array(jsonb_build_object('id', a.id, 'name', a.name, 'is_main', a.is_main))
               )
               WHEN m.scope IN ('workspace'::memory_scope, 'public'::memory_scope) THEN jsonb_build_object(
                 'kind', m.scope::text,
                 'label', 'All agents in the workspace',
                 'agents', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object('id', ag.id, 'name', ag.name, 'is_main', ag.is_main) ORDER BY ag.is_main DESC, ag.name)
                   FROM agents ag WHERE ag.workspace_id = m.workspace_id
                 ), '[]'::jsonb)
               )
               WHEN m.scope = 'shared'::memory_scope THEN jsonb_build_object(
                 'kind', 'shared',
                 'label', 'Agents with an explicit grant',
                 'agents', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object('id', ga.id, 'name', COALESCE(ga.name, g.grantee_agent), 'is_main', ga.is_main, 'permissions', g.permissions) ORDER BY COALESCE(ga.name, g.grantee_agent))
                   FROM agent_grants g
                   LEFT JOIN agents ga ON ga.workspace_id = g.workspace_id AND ga.id = g.grantee_agent
                   WHERE g.workspace_id = m.workspace_id AND g.grantor_agent = m.agent_id AND 'read' = ANY(g.permissions)
                 ), '[]'::jsonb)
               )
               ELSE jsonb_build_object('kind', m.scope::text, 'label', 'Unknown', 'agents', '[]'::jsonb)
             END AS usage_context
      FROM memories m
      JOIN workspaces w ON w.id = m.workspace_id
      LEFT JOIN agents a ON a.workspace_id = m.workspace_id AND a.id = m.agent_id
      LEFT JOIN users u ON u.id = m.who
      LEFT JOIN users uu ON uu.id = m.updated_by
      LEFT JOIN users ru ON ru.id = m.reviewed_by
      WHERE m.id = ${id}
        ${memoryVisibility(tx, scope)}
    `;
    if (rows.length > 0) {
      await tx`UPDATE memories SET access_count = access_count + 1, last_accessed = now() WHERE id = ${id}`;
    }
    return rows[0] ?? null;
  });
  if (!result) return { status: 404, body: { error: "not found" } };
  return { status: 200, body: result };
}

interface PatchMemoryBody {
  status?: "active" | "superseded" | "conflict_pending" | "archived";
  importance?: number;
  pinned?: boolean;
  manual_override?: boolean;
  tags_add?: string[];
  tags_remove?: string[];
  project_id?: string | null;
  observed_at?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  source_authority?: number;
  truth_status?: "unreviewed" | "verified" | "questionable" | "incorrect" | "outdated";
}

export async function patchMemory(scope: Scope, id: string, body: PatchMemoryBody) {
  // truth_status is the review verdict: admin only, like POST /memories/:id/review.
  if (body?.truth_status !== undefined && !scope.isAdmin) {
    return { status: 403, body: { error: "admin required to change truth_status" } };
  }
  const result = await withScope(scope, async (tx) => {
    const existing = await tx`SELECT m.id FROM memories m WHERE m.id = ${id}
      ${memoryVisibility(tx, scope)} FOR UPDATE`;
    if (!existing.length) return null;

    if (body.status !== undefined) {
      await includeDeleted(tx); // status may become 'deleted' (sql/033)
      await tx`UPDATE memories SET status = ${body.status}::memory_status, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.importance !== undefined) {
      await tx`UPDATE memories SET importance = ${body.importance}, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.pinned !== undefined) {
      await tx`UPDATE memories SET pinned = ${body.pinned}, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.manual_override !== undefined) {
      await tx`UPDATE memories SET manual_override = ${body.manual_override}, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.tags_add) {
      for (const t of body.tags_add) {
        await tx`INSERT INTO memory_tags (memory_id, tag) VALUES (${id}, ${t}) ON CONFLICT DO NOTHING`;
      }
    }
    if (body.tags_remove) {
      for (const t of body.tags_remove) {
        await tx`DELETE FROM memory_tags WHERE memory_id = ${id} AND tag = ${t}`;
      }
    }
    if (body.project_id !== undefined) {
      await tx`UPDATE memories SET project_id = ${body.project_id}, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.observed_at !== undefined) {
      await tx`UPDATE memories SET observed_at = COALESCE(${body.observed_at}::timestamptz, observed_at), updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.valid_from !== undefined) {
      await tx`UPDATE memories SET valid_from = ${body.valid_from}::timestamptz, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.valid_until !== undefined) {
      await tx`UPDATE memories SET valid_until = ${body.valid_until}::timestamptz, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.source_authority !== undefined) {
      await tx`UPDATE memories SET source_authority = ${body.source_authority}, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }
    if (body.truth_status !== undefined) {
      await tx`UPDATE memories SET truth_status = ${body.truth_status}::memory_truth_status, updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
    }

    await audit(tx, scope, "memory.patch", "memory", id, body);

    const rows = await tx`SELECT id::text FROM memories WHERE id = ${id}`;
    return rows[0] ?? null;
  });
  if (!result) return { status: 404, body: { error: "not found" } };
  return { status: 200, body: { ok: true } };
}

export async function deleteMemory(
  scope: Scope,
  id: string,
  hard: boolean,
  reason: string | null,
) {
  await withScope(scope, async (tx) => {
    const rows = await tx`SELECT m.content_hash FROM memories m WHERE m.id = ${id} ${memoryVisibility(tx, scope)} FOR UPDATE`;
    if (rows.length === 0) return;
    const hash = (rows[0] as { content_hash: string }).content_hash;

    if (hard) {
      await tx`DELETE FROM memories WHERE id = ${id}`;
      await audit(tx, scope, "memory.delete_hard", "memory", id, {
        reason,
        content_hash: hash,
      });
    } else {
      await includeDeleted(tx); // the new row is 'deleted' (sql/033)
      await tx`UPDATE memories SET status = 'deleted', updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin') WHERE id = ${id}`;
      await audit(tx, scope, "memory.delete_soft", "memory", id, { reason });
    }
  });
  return { status: 204, body: null };
}

interface SearchBody extends ReadWindowInput {
  query: string;
  agent_id?: string;
  type?: string;
  scope?: "private" | "workspace" | "shared" | "public";
  k?: number;
  limit?: number;
  dual_recall?: boolean;
  rerank?: boolean;
  min_importance?: number;
  min_confidence?: number;
  origins?: string[];
  types?: string[];
  memory_class?: string[];
  scopes?: ("private" | "workspace" | "shared" | "public")[];
  tags?: string[];
  session_id?: string | null;
  project_id?: string | null;
  max_age_days?: number;
  // knobs
  min_score?: number;
  mmr_lambda?: number;
  recency_half_life_days?: number;
  weight_fts?: number;
  weight_vec?: number;
  pinned_first?: boolean;
  as_of?: string;
  include_expired?: boolean;
  use_graph?: boolean;
}

interface ListMemoriesQuery extends ReadWindowInput {
  limit?: number;
  offset?: number;
  status?: "active" | "deleted" | "superseded" | "archived" | "conflict_pending";
  truth_status?: "unreviewed" | "verified" | "questionable" | "incorrect" | "outdated";
  type?: string;
  category?: string;
  origin?: string;
  scope?: "private" | "workspace" | "shared" | "public";
  since?: string; // ISO timestamp
  min_importance?: number;
  pinned?: boolean;
  project_id?: string;
  agent_id?: string;
  source_type?: string;
}

interface AgentAccessibleMemoriesQuery {
  limit?: number;
  offset?: number;
  status?: "active" | "deleted" | "superseded" | "archived" | "conflict_pending";
  type?: string;
  include_user_personal?: boolean;
  user_id?: string;
}

type MemoryDbRow = Record<string, unknown> & {
  id?: string;
  type?: string | null;
  scope?: string | null;
  agent_id?: string | null;
  project_id?: string | null;
  status?: string | null;
  created_at?: string | Date | null;
  updated_at?: string | Date | null;
};

interface AgentMemoryAccessRow {
  memory: MemoryDbRow;
  access_sources: string[];
}

export async function listMemories(scope: Scope, q: ListMemoriesQuery) {
  if (!validReadWindow(q)) return { status: 400, body: { error: "invalid read window" } };
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 500);
  const offset = Math.max(q.offset ?? 0, 0);
  const status = q.status ?? "active";

  const result = await withScope(scope, async (tx) => {
    const total = await tx<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories m
      WHERE m.status = ${status}::memory_status
        ${memoryVisibility(tx, scope)}
        ${memoryReadWindow(tx, q)}
        ${q.type ? tx`AND type = ${q.type}` : tx``}
        ${q.category ? tx`AND category = ${q.category}` : tx``}
        ${q.origin ? tx`AND origin = ${q.origin}` : tx``}
        ${q.scope ? tx`AND scope = ${q.scope}::memory_scope` : tx``}
        ${q.since ? tx`AND created_at >= ${q.since}::timestamptz` : tx``}
        ${q.min_importance !== undefined ? tx`AND importance >= ${q.min_importance}` : tx``}
        ${q.pinned !== undefined ? tx`AND pinned = ${q.pinned}` : tx``}
        ${q.project_id ? tx`AND project_id = ${q.project_id}` : tx``}
        ${q.agent_id ? tx`AND agent_id = ${q.agent_id}` : tx``}
        ${q.source_type ? tx`AND source_type = ${q.source_type}` : tx``}
        ${q.truth_status ? tx`AND truth_status = ${q.truth_status}::memory_truth_status` : tx``}
    `;
    const rows = await tx`
      SELECT
             m.id::text, m.tenant_id, m.workspace_id, m.agent_id,
             m.scope::text, m.type, m.category, m.memory_class::text,
             m.content, m.importance, m.confidence,
             m.status::text, m.truth_status::text, m.pinned,
             m.origin::text, m.source_id, m.source_type, m.who, m.why,
             m.project_id, m.session_id, m.expires_at,
             m.last_accessed, m.access_count, m.version, m.vector_clock,
             m.superseded_by::text, m.conflict_with::text, m.resolution_reason,
             m.manual_override, m.embedding_model, m.extractor_model,
             m.created_at, m.updated_at, m.updated_by,
             m.reviewed_at, m.reviewed_by, m.review_note,
             (SELECT array_agg(tag ORDER BY tag) FROM memory_tags WHERE memory_id = m.id) AS tags,
             EXISTS (SELECT 1 FROM memory_embeddings me WHERE me.memory_id = m.id) AS embedded,
             (SELECT count(*)::int FROM memory_relations mr WHERE mr.src_memory = m.id OR mr.dst_memory = m.id) AS relation_count,
             jsonb_build_object('id', w.id, 'name', w.name, 'tenant_id', w.tenant_id, 'owner_id', w.owner_id) AS workspace,
             jsonb_build_object('id', a.id, 'name', a.name, 'is_main', a.is_main) AS owner_agent,
             CASE WHEN u.id IS NULL THEN NULL ELSE jsonb_build_object('id', u.id, 'email', u.email, 'display_name', u.display_name, 'is_admin', u.is_admin) END AS generated_by_user,
             CASE WHEN uu.id IS NULL THEN NULL ELSE jsonb_build_object('id', uu.id, 'email', uu.email, 'display_name', uu.display_name, 'is_admin', uu.is_admin) END AS updated_by_user,
             CASE WHEN ru.id IS NULL THEN NULL ELSE jsonb_build_object('id', ru.id, 'email', ru.email, 'display_name', ru.display_name, 'is_admin', ru.is_admin) END AS reviewed_by_user,
             CASE
               WHEN m.scope = 'private'::memory_scope THEN jsonb_build_object(
                 'kind', 'private',
                 'label', 'Owner agent only',
                 'agents', jsonb_build_array(jsonb_build_object('id', a.id, 'name', a.name, 'is_main', a.is_main))
               )
               WHEN m.scope IN ('workspace'::memory_scope, 'public'::memory_scope) THEN jsonb_build_object(
                 'kind', m.scope::text,
                 'label', 'All agents in the workspace',
                 'agents', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object('id', ag.id, 'name', ag.name, 'is_main', ag.is_main) ORDER BY ag.is_main DESC, ag.name)
                   FROM agents ag WHERE ag.workspace_id = m.workspace_id
                 ), '[]'::jsonb)
               )
               WHEN m.scope = 'shared'::memory_scope THEN jsonb_build_object(
                 'kind', 'shared',
                 'label', 'Agents with an explicit grant',
                 'agents', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object('id', ga.id, 'name', COALESCE(ga.name, g.grantee_agent), 'is_main', ga.is_main, 'permissions', g.permissions) ORDER BY COALESCE(ga.name, g.grantee_agent))
                   FROM agent_grants g
                   LEFT JOIN agents ga ON ga.workspace_id = g.workspace_id AND ga.id = g.grantee_agent
                   WHERE g.workspace_id = m.workspace_id AND g.grantor_agent = m.agent_id AND 'read' = ANY(g.permissions)
                 ), '[]'::jsonb)
               )
               ELSE jsonb_build_object('kind', m.scope::text, 'label', 'Unknown', 'agents', '[]'::jsonb)
             END AS usage_context
      FROM memories m
      JOIN workspaces w ON w.id = m.workspace_id
      LEFT JOIN agents a ON a.workspace_id = m.workspace_id AND a.id = m.agent_id
      LEFT JOIN users u ON u.id = m.who
      LEFT JOIN users uu ON uu.id = m.updated_by
      LEFT JOIN users ru ON ru.id = m.reviewed_by
      WHERE m.status = ${status}::memory_status
        ${memoryVisibility(tx, scope)}
        ${memoryReadWindow(tx, q)}
        ${q.type ? tx`AND m.type = ${q.type}` : tx``}
        ${q.category ? tx`AND m.category = ${q.category}` : tx``}
        ${q.origin ? tx`AND m.origin = ${q.origin}` : tx``}
        ${q.scope ? tx`AND m.scope = ${q.scope}::memory_scope` : tx``}
        ${q.since ? tx`AND m.created_at >= ${q.since}::timestamptz` : tx``}
        ${q.min_importance !== undefined ? tx`AND m.importance >= ${q.min_importance}` : tx``}
        ${q.pinned !== undefined ? tx`AND m.pinned = ${q.pinned}` : tx``}
        ${q.project_id ? tx`AND m.project_id = ${q.project_id}` : tx``}
        ${q.agent_id ? tx`AND m.agent_id = ${q.agent_id}` : tx``}
        ${q.source_type ? tx`AND m.source_type = ${q.source_type}` : tx``}
        ${q.truth_status ? tx`AND m.truth_status = ${q.truth_status}::memory_truth_status` : tx``}
      ORDER BY m.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
    return { total: total[0].n, rows };
  });
  return {
    status: 200,
    body: { total: result.total, limit, offset, results: result.rows },
  };
}

export async function listAgentAccessibleMemories(scope: Scope, agentId: string, q: AgentAccessibleMemoriesQuery) {
  // Listing "what agent X can see" is impersonation unless the caller is X or an admin.
  if (!canActForAgent(scope, agentId)) {
    return { status: 403, body: { error: "can only list memories for the agent this token acts as" } };
  }
  const limit = Math.min(Math.max(q.limit ?? 500, 1), 1000);
  const offset = Math.max(q.offset ?? 0, 0);
  const status = q.status ?? "active";
  const type = q.type?.trim() || null;
  const effectiveUserId = scope.isAdmin && q.user_id?.trim() ? q.user_id.trim() : scope.userId;
  const userPersonalAgentId = `user:${effectiveUserId}`;
  const includeUserPersonal = q.include_user_personal !== false;
  const agentScope: Scope = { ...scope, agentId };

  const result = await withScope(agentScope, async (tx) => {
    const filters = tx`
      m.workspace_id = ${scope.workspaceId}
      AND m.status = ${status}::memory_status
      ${type ? tx`AND m.type = ${type}` : tx``}
      AND (
        m.scope IN ('workspace', 'public')
        OR (m.scope = 'private' AND m.agent_id = ${agentId})
        OR (
          m.scope = 'shared'
          AND EXISTS (
            SELECT 1
              FROM agent_grants g
             WHERE g.workspace_id = m.workspace_id
               AND g.grantor_agent = m.agent_id
               AND g.grantee_agent = ${agentId}
               AND 'read' = ANY(g.permissions)
          )
        )
        OR EXISTS (
          SELECT 1
            FROM agents a
           WHERE a.workspace_id = m.workspace_id
             AND a.id = ${agentId}
             AND a.is_main = true
        )
        ${includeUserPersonal ? tx`OR (m.scope = 'private' AND m.agent_id = ${userPersonalAgentId})` : tx``}
      )
    `;

    const totalRows = await tx<Array<{ n: number }>>`
      SELECT count(*)::int AS n
        FROM memories m
       WHERE ${filters}
    `;

    const rows = await tx<Array<{ memory: MemoryDbRow; access_sources: string[] }>>`
      SELECT
        to_jsonb(m) AS memory,
        ARRAY_REMOVE(ARRAY[
          CASE
            WHEN EXISTS (
              SELECT 1
                FROM agents a
               WHERE a.workspace_id = m.workspace_id
                 AND a.id = ${agentId}
                 AND a.is_main = true
            ) THEN 'agent:main'
            WHEN m.scope IN ('workspace', 'public') THEN 'agent:workspace_or_public'
            WHEN m.scope = 'private' AND m.agent_id = ${agentId} THEN 'agent:private'
            WHEN m.scope = 'shared' AND EXISTS (
              SELECT 1
                FROM agent_grants g
               WHERE g.workspace_id = m.workspace_id
                 AND g.grantor_agent = m.agent_id
                 AND g.grantee_agent = ${agentId}
                 AND 'read' = ANY(g.permissions)
            ) THEN 'agent:shared_grant'
            ELSE NULL
          END,
          CASE WHEN m.scope = 'private' AND m.agent_id = ${userPersonalAgentId} THEN 'user:personal' ELSE NULL END
        ], NULL) AS access_sources
      FROM memories m
      WHERE ${filters}
      ORDER BY m.type ASC, m.created_at DESC, m.id ASC
      LIMIT ${limit} OFFSET ${offset}
    `;

    return {
      total: totalRows[0]?.n ?? rows.length,
      rows: rows.map((row) => ({ memory: row.memory, access_sources: row.access_sources ?? [] } satisfies AgentMemoryAccessRow)),
    };
  });

  return {
    status: 200,
    body: {
      agentId,
      userPersonalAgentId,
      workspaceId: scope.workspaceId,
      total: result.total,
      limit,
      offset,
      memories: result.rows,
    },
  };
}

export async function searchMemories(scope: Scope, body: SearchBody) {
  if (!validReadWindow(body)) return { status: 400, body: { error: "invalid read window" } };
  if (!body.query && (body as any).q) body.query = (body as any).q;
  if (!body.query) return { status: 400, body: { error: "query is required" } };
  const requestedLimit = body.limit ?? body.k ?? 10;
  const k = Math.min(Math.max(requestedLimit, 1), 100);

  const core: CoreSearchBody = {
    project_ids:body.project_ids,owner_agent_ids:body.owner_agent_ids,unassigned_project:body.unassigned_project,
    query: body.query,
    k,
    include_documents: false,
    include_memories: true,
    project_id: body.project_id ?? null,
    session_id: body.session_id ?? null,
    min_importance: body.min_importance,
    min_confidence: body.min_confidence,
    origins: body.origins,
    types: body.types ?? (body.type ? [body.type] : undefined),
    agent_id: body.agent_id,
    memory_class: body.memory_class,
    scopes: body.scopes ?? (body.scope ? [body.scope] : undefined),
    tags: body.tags,
    max_age_days: body.max_age_days,
    min_score: body.min_score,
    mmr_lambda: body.mmr_lambda,
    recency_half_life_days: body.recency_half_life_days,
    weight_fts: body.weight_fts,
    weight_vec: body.weight_vec,
    pinned_first: body.pinned_first,
    as_of: body.as_of,
    include_expired: body.include_expired,
    use_graph: body.use_graph,
  };

  const result = await searchCore(scope, core);
  let mems = result.memories;
  if (body.rerank && mems.length > 0) {
    mems = await rerank(body.query, mems, k);
  }
  const metadata = mems.length ? await withScope(scope, async (tx) => await tx`
    SELECT id::text, agent_id, project_id, session_id, type, scope::text, category,
           importance, confidence, expires_at, updated_at, source_id, source_type, origin::text
    FROM memories WHERE workspace_id = ${scope.workspaceId}
      AND id = ANY(${mems.map((m) => m.id)}::uuid[])
  `) : [];
  const byId = new Map(metadata.map((m) => [String(m.id), m]));
  return {
    status: 200,
    body: {
      results: mems.filter((r) => byId.has(r.id)).map((r) => ({
        ...byId.get(r.id),
        id: r.id,
        content: r.content,
        score: r.score,
        snippet: r.snippet,
        pinned: r.pinned,
        created_at: r.created_at,
      })),
    },
  };
}

interface FeedbackBody {
  feedback: "useful" | "wrong" | "stale" | "irrelevant" | "missing_context";
  notes?: string;
  metadata?: Record<string, unknown>;
}

export async function feedbackMemory(scope: Scope, id: string, body: FeedbackBody) {
  const valid = new Set(["useful", "wrong", "stale", "irrelevant", "missing_context"]);
  if (!body?.feedback || !valid.has(body.feedback)) {
    return { status: 400, body: { error: "feedback must be one of useful, wrong, stale, irrelevant, missing_context" } };
  }

  return await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ id: string }>>`
      SELECT m.id::text
      FROM memories m
      WHERE m.id = ${id}::uuid
        AND m.workspace_id = ${scope.workspaceId}
        AND m.status <> 'deleted'
        AND (
          m.scope IN ('workspace', 'public')
          OR (m.scope = 'private' AND m.agent_id = ${scope.agentId})
          OR (m.scope = 'shared' AND EXISTS (
            SELECT 1 FROM agent_grants g
            WHERE g.workspace_id = ${scope.workspaceId}
              AND g.grantor_agent = m.agent_id
              AND g.grantee_agent = ${scope.agentId}
              AND 'read' = ANY(g.permissions)
          ))
          OR EXISTS (
            SELECT 1 FROM agents a
            WHERE a.workspace_id = ${scope.workspaceId}
              AND a.id = ${scope.agentId}
              AND a.is_main = true
          )
        )
      LIMIT 1
    `;
    if (rows.length === 0) return { status: 404, body: { error: "memory not found" } };

    const inserted = await tx<Array<{ id: string }>>`
      INSERT INTO memory_feedback (
        tenant_id, workspace_id, memory_id, agent_id, user_id, feedback, notes, metadata
      ) VALUES (
        ${scope.tenantId}, ${scope.workspaceId}, ${id}::uuid, ${scope.agentId}, ${scope.userId},
        ${body.feedback}, ${body.notes ?? null}, ${JSON.stringify(body.metadata ?? {})}::jsonb
      )
      RETURNING id::text
    `;
    await tx`
      UPDATE memories
      SET access_count = access_count + 1,
          last_accessed = now()
      WHERE id = ${id}::uuid
    `;
    await audit(tx, scope, "memory.feedback", "memory", id, { feedback: body.feedback, notes: body.notes ?? null });

    const summary = await tx<Array<{ feedback: string; n: number }>>`
      SELECT feedback, count(*)::int AS n
      FROM memory_feedback
      WHERE memory_id = ${id}::uuid
      GROUP BY feedback
      ORDER BY feedback
    `;
    return {
      status: 201,
      body: {
        id: inserted[0].id,
        memory_id: id,
        feedback: body.feedback,
        summary: Object.fromEntries(summary.map((r) => [r.feedback, r.n])),
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Supersede / Resolve (Phase 3) ---------------------------------------------
// ---------------------------------------------------------------------------

interface SupersedeBody {
  by_id: string;
  reason?: string;
}

export async function supersedeMemory(
  scope: Scope,
  id: string,
  body: SupersedeBody,
) {
  if (!body?.by_id) return { status: 400, body: { error: "by_id required" } };
  if (body.by_id === id) return { status: 400, body: { error: "by_id == id" } };

  return await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ id: string; workspace_id: string; status: string }>>`
      SELECT id::text, workspace_id::text, status::text
      FROM memories WHERE id IN (${id}::uuid, ${body.by_id}::uuid)
    `;
    if (rows.length !== 2) return { status: 404, body: { error: "memory not found" } };
    const wsA = rows[0].workspace_id;
    const wsB = rows[1].workspace_id;
    if (wsA !== wsB) return { status: 400, body: { error: "workspace mismatch" } };

    await tx`
      UPDATE memories
      SET status = 'superseded'::memory_status,
          superseded_by = ${body.by_id}::uuid,
          conflict_with = NULL,
          resolution_reason = ${body.reason ?? null},
          manual_override = true,
          updated_at = now(),
          updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
      WHERE id = ${id}::uuid
    `;
    await tx`
      INSERT INTO memory_relations (
        tenant_id, workspace_id, src_memory, dst_memory, kind, confidence, detected_by
      )
      SELECT m.tenant_id, m.workspace_id, ${body.by_id}::uuid, ${id}::uuid,
             'supersedes'::relation_kind, 1.0, 'user'
      FROM memories m WHERE m.id = ${id}::uuid
      ON CONFLICT DO NOTHING
    `;
    await audit(tx, scope, "memory.supersede", "memory", id, { by_id: body.by_id, reason: body.reason });
    return { status: 200, body: { id, superseded_by: body.by_id } };
  });
}

interface ResolveBody {
  decision: "keep_new" | "keep_old" | "keep_both";
  reason?: string;
}

export async function resolveConflict(
  scope: Scope,
  id: string,
  body: ResolveBody,
) {
  if (!body?.decision) return { status: 400, body: { error: "decision required" } };
  const valid = new Set(["keep_new", "keep_old", "keep_both"]);
  if (!valid.has(body.decision)) return { status: 400, body: { error: "invalid decision" } };

  return await withScope(scope, async (tx) => {
    const rows = await tx<
      Array<{ id: string; status: string; conflict_with: string | null; workspace_id: string }>
    >`
      SELECT id::text, status::text, conflict_with::text, workspace_id::text
      FROM memories WHERE id = ${id}::uuid
    `;
    if (rows.length === 0) return { status: 404, body: { error: "memory not found" } };
    const me = rows[0];
    if (me.status !== "conflict_pending" || !me.conflict_with) {
      return { status: 409, body: { error: "memory is not in conflict_pending state" } };
    }
    const other = me.conflict_with;

    if (body.decision === "keep_new") {
      // This memory wins; the other one is superseded by it.
      await tx`
        UPDATE memories
        SET status = 'superseded'::memory_status,
            superseded_by = ${id}::uuid,
            conflict_with = NULL,
            resolution_reason = ${body.reason ?? null},
            manual_override = true,
            updated_at = now(), updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
        WHERE id = ${other}::uuid
      `;
      await tx`
        UPDATE memories
        SET status = 'active'::memory_status,
            conflict_with = NULL,
            resolution_reason = ${body.reason ?? null},
            manual_override = true,
            updated_at = now(), updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
        WHERE id = ${id}::uuid
      `;
    } else if (body.decision === "keep_old") {
      // This memory loses; it is superseded by the other one.
      await tx`
        UPDATE memories
        SET status = 'superseded'::memory_status,
            superseded_by = ${other}::uuid,
            conflict_with = NULL,
            resolution_reason = ${body.reason ?? null},
            manual_override = true,
            updated_at = now(), updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
        WHERE id = ${id}::uuid
      `;
    } else {
      // keep_both: ambas activas, marcadas manual_override.
      await tx`
        UPDATE memories
        SET status = 'active'::memory_status,
            conflict_with = NULL,
            resolution_reason = ${body.reason ?? null},
            manual_override = true,
            updated_at = now(), updated_by = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
        WHERE id IN (${id}::uuid, ${other}::uuid)
      `;
    }

    await audit(tx, scope, "memory.resolve", "memory", id, {
      decision: body.decision,
      other_id: other,
      reason: body.reason,
    });
    return { status: 200, body: { id, decision: body.decision, other_id: other } };
  });
}

interface AutoResolveConflictsBody {
  limit?: number;
  confidence_delta?: number;
  importance_delta?: number;
  reason?: string;
}


function normalizeConflictText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\n\r\t ]+/g, " ")
    .trim();
}

function lexicalOverlap(a: string, b: string): number {
  const left = new Set(normalizeConflictText(a).split(/\W+/).filter((w) => w.length > 3));
  const right = new Set(normalizeConflictText(b).split(/\W+/).filter((w) => w.length > 3));
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  for (const word of left) if (right.has(word)) overlap++;
  return overlap / Math.max(left.size, right.size, 1);
}

function looksLikeFilePath(value: string): boolean {
  const text = normalizeConflictText(value);
  return /([a-z]:\\|produccion\\|\\|\/).+\.(xlsx|xls|pdf|docx|csv|txt)\b/.test(text);
}

function fileVersionScore(value: string): number {
  const text = normalizeConflictText(value);
  let score = 0;
  if (/corregid|corrected|final|definitiv/.test(text)) score += 3;
  if (/v[2-9]\b|rev(ision)?\b|actualizad/.test(text)) score += 2;
  if (/20\d{2}|\b\d{6,8}\b/.test(text)) score += 1;
  return score;
}

function classifyAutoConflict(
  current: { content: string; confidence: number; importance: number; created_at: string },
  other: { content: string; confidence: number; importance: number; created_at: string },
  confidenceDelta: number,
  importanceDelta: number,
): { decision: ResolveBody["decision"]; reason: string } | null {
  const currentNorm = normalizeConflictText(current.content);
  const otherNorm = normalizeConflictText(other.content);
  if (currentNorm === otherNorm) {
    return { decision: "keep_old", reason: "auto:exact_duplicate" };
  }

  const overlap = lexicalOverlap(current.content, other.content);
  if (overlap >= 0.9) {
    const currentIsFile = looksLikeFilePath(current.content);
    const otherIsFile = looksLikeFilePath(other.content);
    if (currentIsFile && otherIsFile) {
      const currentScore = fileVersionScore(current.content);
      const otherScore = fileVersionScore(other.content);
      if (currentScore !== otherScore) {
        return {
          decision: currentScore > otherScore ? "keep_new" : "keep_old",
          reason: "auto:file_version_supersede",
        };
      }
      return {
        decision: new Date(current.created_at).getTime() >= new Date(other.created_at).getTime() ? "keep_new" : "keep_old",
        reason: "auto:file_path_recency",
      };
    }
    return {
      decision: new Date(current.created_at).getTime() >= new Date(other.created_at).getTime() ? "keep_new" : "keep_old",
      reason: "auto:near_duplicate",
    };
  }

  const confDiff = current.confidence - other.confidence;
  if (Math.abs(confDiff) >= confidenceDelta) {
    return {
      decision: confDiff > 0 ? "keep_new" : "keep_old",
      reason: `auto:confidence_delta(${confidenceDelta})`,
    };
  }
  const impDiff = current.importance - other.importance;
  if (Math.abs(impDiff) >= importanceDelta) {
    return {
      decision: impDiff > 0 ? "keep_new" : "keep_old",
      reason: `auto:importance_delta(${importanceDelta})`,
    };
  }
  return { decision: "keep_both", reason: "auto:keep_both_fallback" };
}

export async function autoResolveConflicts(
  scope: Scope,
  body: AutoResolveConflictsBody = {},
) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin required" } };
  const limit = Math.min(Math.max(body.limit ?? 500, 1), 1000);
  const confidenceDelta = body.confidence_delta ?? 0.05;
  const importanceDelta = body.importance_delta ?? 0.05;

  const conflicts = await withScope(scope, async (tx) => {
    return await tx<Array<{
      id: string;
      other_id: string | null;
      confidence: number;
      importance: number;
      other_confidence: number | null;
      other_importance: number | null;
      content: string;
      other_content: string | null;
      created_at: string;
      other_created_at: string | null;
    }>>`
      SELECT m.id::text,
             m.conflict_with::text AS other_id,
             m.confidence,
             m.importance,
             o.confidence AS other_confidence,
             o.importance AS other_importance,
             m.content,
             o.content AS other_content,
             m.created_at::text,
             o.created_at::text AS other_created_at
      FROM memories m
      LEFT JOIN memories o ON o.id = m.conflict_with
      WHERE m.status = 'conflict_pending'::memory_status
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `;
  });

  const resolved: Array<{ id: string; decision: ResolveBody["decision"]; other_id: string | null }> = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const row of conflicts) {
    if (!row.other_id || row.other_confidence === null || row.other_importance === null) {
      skipped.push({ id: row.id, reason: "missing counterpart" });
      continue;
    }

    const auto = classifyAutoConflict(
      { content: row.content, confidence: row.confidence, importance: row.importance, created_at: row.created_at },
      { content: row.other_content ?? '', confidence: row.other_confidence, importance: row.other_importance, created_at: row.other_created_at ?? row.created_at },
      confidenceDelta,
      importanceDelta,
    );
    const decision = auto?.decision ?? "keep_both";

    const res = await resolveConflict(scope, row.id, {
      decision,
      reason: body.reason ?? auto?.reason ?? `auto-resolved by Memory-Hub (${decision}; confidence_delta=${confidenceDelta}; importance_delta=${importanceDelta})`,
    });

    if (res.status === 200) {
      resolved.push({ id: row.id, decision, other_id: row.other_id });
    } else {
      skipped.push({ id: row.id, reason: (res.body as { error?: string })?.error ?? `status ${res.status}` });
    }
  }

  return {
    status: 200,
    body: {
      resolved: resolved.length,
      skipped: skipped.length,
      details: { resolved, skipped },
    },
  };
}

// ---------------------------------------------------------------------------
// Review (truth_status)
// ---------------------------------------------------------------------------
const VALID_TRUTH_STATUSES = new Set(["unreviewed", "verified", "questionable", "incorrect", "outdated"]);

export async function reviewMemory(
  scope: Scope,
  id: string,
  body: { truth_status: string; review_note?: string },
) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin required" } };
  if (!body?.truth_status) return { status: 400, body: { error: "truth_status is required" } };
  if (!VALID_TRUTH_STATUSES.has(body.truth_status)) {
    return { status: 400, body: { error: `invalid truth_status; valid values: ${[...VALID_TRUTH_STATUSES].join(", ")}` } };
  }

  const result = await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ id: string }>>`
      UPDATE memories
      SET truth_status = ${body.truth_status}::memory_truth_status,
          reviewed_at  = now(),
          reviewed_by  = COALESCE(${scope.userId ?? null}, 'memory-hub-admin'),
          review_note  = ${body.review_note ?? null},
          updated_at   = now(),
          updated_by   = COALESCE(${scope.userId ?? null}, 'memory-hub-admin')
      WHERE id = ${id}::uuid
        AND workspace_id = ${scope.workspaceId}
      RETURNING id::text
    `;
    if (rows.length === 0) return null;
    await audit(tx, scope, "memory.review", "memory", id, {
      truth_status: body.truth_status,
      review_note: body.review_note,
    });
    return rows[0];
  });

  if (!result) return { status: 404, body: { error: "memory not found" } };

  return { status: 200, body: { id, truth_status: body.truth_status, reviewed_by: scope.userId ?? 'memory-hub-admin' } };
}
