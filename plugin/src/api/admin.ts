// src/api/admin.ts — admin endpoints: tokens, tenant provisioning, jobs, audit.
import { createHash, randomBytes } from "node:crypto";
import { sql, withScope } from "../db.ts";
import type { Scope } from "../db.ts";

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

type Denied = { status: 400 | 403; body: { error: string } };
const forbidden = (error: string): Denied => ({ status: 403, body: { error } });

/**
 * A workspace-bound admin token administers only its own workspace: it cannot
 * touch tenant-wide objects (users, new workspaces) or another workspace, and
 * it cannot mint a token broader than itself.
 */
function boundWorkspace(scope: Scope): string | null {
  return scope.boundWorkspaceId ?? null;
}
function requireUnbound(scope: Scope): Denied | null {
  return boundWorkspace(scope) ? forbidden("workspace-bound admin token: tenant-wide operation not allowed") : null;
}
function requireWorkspace(scope: Scope, workspaceId: string | null | undefined): Denied | null {
  const bound = boundWorkspace(scope);
  return bound && workspaceId !== bound ? forbidden("workspace-bound admin token: other workspace") : null;
}

export async function createApiToken(
  scope: Scope,
  body: {
    name?: string;
    user_id?: string | null;
    is_admin?: boolean;
    workspace_id?: string | null;
    agent_id?: string | null;
    expires_at?: string | null;
  },
) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 128) : "api-token";
  const userId = body?.user_id ?? scope.userId;
  const workspaceId = body?.workspace_id ?? null;
  const agentId = body?.agent_id ?? null;
  if (!validId(userId)) return { status: 400, body: { error: "invalid user_id" } };
  if (workspaceId !== null && !validId(workspaceId)) return { status: 400, body: { error: "invalid workspace_id" } };
  if (agentId !== null && !validId(agentId)) return { status: 400, body: { error: "invalid agent_id" } };
  if (agentId !== null && workspaceId === null) {
    return { status: 400, body: { error: "agent_id requires workspace_id" } };
  }
  let expiresAt: string | null = null;
  if (body?.expires_at != null) {
    const t = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
    if (!Number.isFinite(t)) return { status: 400, body: { error: "invalid expires_at" } };
    if (t <= Date.now()) return { status: 400, body: { error: "expires_at must be in the future" } };
    expiresAt = new Date(t).toISOString();
  }
  // An expiring token cannot mint one that outlives it (or never expires).
  if (scope.expiresAt) {
    if (expiresAt === null || Date.parse(expiresAt) > Date.parse(scope.expiresAt)) {
      return forbidden("an expiring token can only mint tokens that expire no later than itself");
    }
  }
  // Never mint a token broader than the caller's: a bound caller can only mint
  // tokens bound to the same workspace (and agent, when it is agent-bound).
  if (boundWorkspace(scope) && workspaceId !== boundWorkspace(scope)) {
    return forbidden("a workspace-bound token can only mint tokens bound to its workspace");
  }
  if (scope.boundAgentId && agentId !== scope.boundAgentId) {
    return forbidden("an agent-bound token can only mint tokens bound to its agent");
  }
  const user = await sql`SELECT 1 FROM users WHERE id = ${userId} AND tenant_id = ${scope.tenantId} LIMIT 1`;
  if (user.length === 0) return { status: 404, body: { error: "user not found in tenant" } };
  if (workspaceId !== null) {
    const ws = await sql`SELECT 1 FROM workspaces WHERE id = ${workspaceId} AND tenant_id = ${scope.tenantId} LIMIT 1`;
    if (ws.length === 0) return { status: 404, body: { error: "workspace not found in tenant" } };
  }
  if (agentId !== null) {
    const agent = await sql`SELECT 1 FROM agents WHERE id = ${agentId} AND workspace_id = ${workspaceId} LIMIT 1`;
    if (agent.length === 0) return { status: 404, body: { error: "agent not found in workspace" } };
  }
  const token = `mh_${randomBytes(32).toString("hex")}`;
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO api_tokens (tenant_id, user_id, name, token_hash, is_admin, workspace_id, agent_id, expires_at)
    VALUES (${scope.tenantId}, ${userId}, ${name}, ${sha256(token)}, ${body?.is_admin === true},
            ${workspaceId}, ${agentId}, ${expiresAt})
    RETURNING id::text
  `;
  return {
    status: 201,
    body: { id: rows[0].id, token, workspace_id: workspaceId, agent_id: agentId, is_admin: body?.is_admin === true },
  };
}

export async function revokeApiToken(scope: Scope, id: string) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  const bound = boundWorkspace(scope);
  const rows = await sql<Array<{ id: string }>>`
    UPDATE api_tokens SET revoked_at = now()
    WHERE id = ${id}::uuid AND tenant_id = ${scope.tenantId}
      ${bound ? sql`AND workspace_id = ${bound}` : sql``}
    RETURNING id::text
  `;
  return rows.length > 0
    ? { status: 200, body: { revoked: true, id: rows[0].id } }
    : { status: 404, body: { error: "token not found" } };
}

// ─── Job management ─────────────────────────────────────────────────────────
// Jobs carry tenant_id/workspace_id (derived from the payload, sql/029). Every
// query below runs inside the caller's RLS scope AND filters by tenant
// explicitly, so an admin only ever sees or requeues its own tenant's jobs.
// Jobs without a tenant (global housekeeping) are operator-only.

const JOB_STATUSES = new Set(["pending", "running", "done", "failed", "cancelled"]);

/**
 * The tenant (and optional workspace) filter applied to every job query. An
 * invalid workspace is rejected rather than ignored (ignoring it would widen
 * the result to the whole tenant); a workspace-bound token is pinned to its
 * workspace.
 */
export function jobScopeFilter(
  scope: Scope,
  workspace?: string | null,
): { ok: true; tenantId: string; workspaceId: string | null } | ({ ok: false } & Denied) {
  if (workspace && !validId(workspace)) return { ok: false, status: 400, body: { error: "invalid workspace" } };
  const denied = workspace ? requireWorkspace(scope, workspace) : null;
  if (denied) return { ok: false, ...denied };
  return { ok: true, tenantId: scope.tenantId, workspaceId: boundWorkspace(scope) ?? workspace ?? null };
}

export async function listFailedJobs(scope: Scope, limit = 50, offset = 0, workspace: string | null = null) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  const f = jobScopeFilter(scope, workspace);
  if (!f.ok) return f;
  const rows = await withScope(scope, (tx) => tx`
    SELECT id::text, kind::text, status::text, attempts, max_attempts,
           error, created_at::text, finished_at::text, worker_id, workspace_id, payload
    FROM ingestion_jobs
    WHERE status = 'failed' AND tenant_id = ${f.tenantId}
      ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
    ORDER BY id DESC
    LIMIT ${limit} OFFSET ${offset}
  `);
  return { status: 200, body: { jobs: rows, total: rows.length } };
}

export async function listAllJobs(scope: Scope, status: string | null, limit = 50, offset = 0, workspace: string | null = null) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  if (status && !JOB_STATUSES.has(status)) return { status: 400, body: { error: "invalid status" } };
  const f = jobScopeFilter(scope, workspace);
  if (!f.ok) return f;
  return await withScope(scope, async (tx) => {
    const rows = await tx`
      SELECT id::text, kind::text, status::text, attempts, max_attempts,
             error, created_at::text, finished_at::text, worker_id, workspace_id
      FROM ingestion_jobs
      WHERE tenant_id = ${f.tenantId}
        ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
        ${status ? tx`AND status = ${status}::job_status` : tx``}
      ORDER BY id DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
    const counts = await tx<Array<{ status: string; n: number }>>`
      SELECT status::text, count(*)::int AS n
      FROM ingestion_jobs
      WHERE tenant_id = ${f.tenantId}
        ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
      GROUP BY status
    `;
    return {
      status: 200,
      body: { jobs: rows, summary: Object.fromEntries(counts.map((c) => [c.status, c.n])) },
    };
  });
}

export async function requeueJobs(scope: Scope, ids: unknown) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  if (ids != null && (!Array.isArray(ids) || ids.some((i) => !Number.isSafeInteger(i)) || ids.length > 10_000)) {
    return { status: 400, body: { error: "ids must be an array of integers" } };
  }
  const f = jobScopeFilter(scope);
  if (!f.ok) return f;
  const list = (ids as number[] | null) ?? [];
  const result = await withScope(scope, (tx) => tx<Array<{ id: string }>>`
    UPDATE ingestion_jobs
    SET status = 'pending', attempts = 0, scheduled_at = now(), error = null
    WHERE status = 'failed' AND tenant_id = ${f.tenantId}
      ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
      ${list.length > 0 ? tx`AND id = ANY(${list}::bigint[])` : tx``}
    RETURNING id::text
  `);
  return { status: 200, body: { requeued: result.length, ids: result.map((r) => r.id) } };
}

export async function jobStats(scope: Scope) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  const f = jobScopeFilter(scope);
  if (!f.ok) return f;
  return await withScope(scope, async (tx) => {
    const stats = await tx`
      SELECT status::text, kind::text, count(*)::int AS n,
             min(created_at)::text AS oldest, max(created_at)::text AS newest
      FROM ingestion_jobs
      WHERE tenant_id = ${f.tenantId}
        ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
      GROUP BY status, kind
      ORDER BY status, kind
    `;
    const summary = await tx<Array<{ status: string; n: number; oldest_pending: string | null }>>`
      SELECT status::text, count(*)::int AS n,
             min(scheduled_at) FILTER (WHERE status = 'pending')::text AS oldest_pending
      FROM ingestion_jobs
      WHERE tenant_id = ${f.tenantId}
        ${f.workspaceId ? tx`AND workspace_id = ${f.workspaceId}` : tx``}
      GROUP BY status
    `;
    return {
      status: 200,
      body: {
        by_kind_status: stats,
        summary: summary.map((s) => ({ status: s.status, count: s.n, oldest_pending: s.oldest_pending })),
      },
    };
  });
}


// ─── Tenant provisioning ────────────────────────────────────────────────────
// These endpoints are deliberately admin-only. All lookups are constrained to
// the caller's tenant so a valid administrator cannot provision across tenants.

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

function cleanText(value: unknown, max = 256): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned.length > 0 && cleaned.length <= max ? cleaned : null;
}

function adminOnly(scope: Scope): { status: 403; body: { error: string } } | null {
  return scope.isAdmin ? null : { status: 403, body: { error: "admin only" } };
}

export async function createUser(
  scope: Scope,
  body: { id?: unknown; email?: unknown; display_name?: unknown; is_admin?: unknown },
) {
  const denied = adminOnly(scope) ?? requireUnbound(scope);
  if (denied) return denied;
  if (!validId(body?.id)) return { status: 400, body: { error: "invalid user id" } };

  const email = body.email === undefined ? null : cleanText(body.email, 320);
  const displayName = body.display_name === undefined ? null : cleanText(body.display_name);
  if ((body.email !== undefined && email === null) || (body.display_name !== undefined && displayName === null)) {
    return { status: 400, body: { error: "invalid user profile" } };
  }

  const existing = await sql`SELECT 1 FROM users WHERE id = ${body.id} LIMIT 1`;
  if (existing.length > 0) return { status: 409, body: { error: "user id already exists" } };

  await sql`
    INSERT INTO users (id, tenant_id, email, display_name, is_admin)
    VALUES (${body.id}, ${scope.tenantId}, ${email}, ${displayName}, ${body.is_admin === true})
  `;
  return { status: 201, body: { id: body.id, tenant_id: scope.tenantId } };
}

export async function createWorkspace(
  scope: Scope,
  body: { id?: unknown; name?: unknown; owner_id?: unknown; agent_id?: unknown; agent_name?: unknown },
) {
  const denied = adminOnly(scope) ?? requireUnbound(scope);
  if (denied) return denied;
  if (!validId(body?.id) || !validId(body?.owner_id)) return { status: 400, body: { error: "invalid workspace or owner id" } };
  const workspaceId = body.id;
  const ownerId = body.owner_id;
  const name = cleanText(body.name);
  if (!name) return { status: 400, body: { error: "invalid workspace name" } };
  const agentId = body.agent_id === undefined ? "main" : validId(body.agent_id) ? body.agent_id : null;
  const agentName = body.agent_name === undefined ? "Main Agent" : cleanText(body.agent_name);
  if (!agentId || !agentName) return { status: 400, body: { error: "invalid agent" } };

  const owner = await sql`
    SELECT 1 FROM users WHERE id = ${ownerId} AND tenant_id = ${scope.tenantId} LIMIT 1
  `;
  if (owner.length === 0) return { status: 404, body: { error: "owner not found in tenant" } };

  try {
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO workspaces (id, tenant_id, name, owner_id)
        VALUES (${workspaceId}, ${scope.tenantId}, ${name}, ${ownerId})
      `;
      await tx`
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES (${workspaceId}, ${ownerId}, 'owner')
      `;
      await tx`
        INSERT INTO agents (id, workspace_id, name, is_main)
        VALUES (${agentId}, ${workspaceId}, ${agentName}, true)
      `;
    });
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "23505") {
      return { status: 409, body: { error: "workspace or agent id already exists" } };
    }
    throw error;
  }
  return { status: 201, body: { id: workspaceId, owner_id: ownerId, agent_id: agentId } };
}

export async function createAgent(
  scope: Scope,
  body: { id?: unknown; workspace_id?: unknown; name?: unknown; is_main?: unknown },
) {
  const denied = adminOnly(scope) ?? requireWorkspace(scope, body?.workspace_id as string | undefined);
  if (denied) return denied;
  if (!validId(body?.id) || !validId(body?.workspace_id)) return { status: 400, body: { error: "invalid agent or workspace id" } };
  const name = cleanText(body.name);
  if (!name) return { status: 400, body: { error: "invalid agent name" } };

  const workspace = await sql`
    SELECT 1 FROM workspaces WHERE id = ${body.workspace_id} AND tenant_id = ${scope.tenantId} LIMIT 1
  `;
  if (workspace.length === 0) return { status: 404, body: { error: "workspace not found in tenant" } };
  try {
    await sql`
      INSERT INTO agents (id, workspace_id, name, is_main)
      VALUES (${body.id}, ${body.workspace_id}, ${name}, ${body.is_main === true})
    `;
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "23505") return { status: 409, body: { error: "agent id already exists in workspace" } };
    throw error;
  }
  return { status: 201, body: { id: body.id, workspace_id: body.workspace_id } };
}

export async function addWorkspaceMember(
  scope: Scope,
  workspaceId: string,
  body: { user_id?: unknown; role?: unknown },
) {
  const denied = adminOnly(scope) ?? requireWorkspace(scope, workspaceId);
  if (denied) return denied;
  if (!validId(workspaceId) || !validId(body?.user_id)) return { status: 400, body: { error: "invalid workspace or user id" } };
  const role = body.role === undefined ? "member" : body.role;
  if (role !== "owner" && role !== "member" && role !== "reader") return { status: 400, body: { error: "invalid member role" } };

  const rows = await sql`
    SELECT w.id
    FROM workspaces w
    JOIN users u ON u.id = ${body.user_id} AND u.tenant_id = w.tenant_id
    WHERE w.id = ${workspaceId} AND w.tenant_id = ${scope.tenantId}
    LIMIT 1
  `;
  if (rows.length === 0) return { status: 404, body: { error: "workspace or user not found in tenant" } };
  await sql`
    INSERT INTO workspace_members (workspace_id, user_id, role)
    VALUES (${workspaceId}, ${body.user_id}, ${role})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
  `;
  return { status: 200, body: { workspace_id: workspaceId, user_id: body.user_id, role } };
}

export async function listAudit(scope: Scope, workspace: string | null, since: string | null, limit = 100) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin only" } };
  if (since && !Number.isFinite(Date.parse(since))) return { status: 400, body: { error: "invalid since" } };
  if (workspace && !validId(workspace)) return { status: 400, body: { error: "invalid workspace" } };
  const deniedWs = workspace ? requireWorkspace(scope, workspace) : null;
  if (deniedWs) return deniedWs;
  workspace = boundWorkspace(scope) ?? workspace;
  const n = Number.isFinite(limit) ? Math.max(1, Math.min(limit, 1000)) : 100;
  const rows = await withScope(scope, (tx) => tx`
    SELECT id::text, actor_user, actor_agent, tenant_id, workspace_id,
           action, target_type, target_id, payload_hash, metadata, ts::text AS created_at
    FROM audit_log WHERE tenant_id = ${scope.tenantId}
      ${workspace ? tx`AND workspace_id = ${workspace}` : tx``}
      ${since ? tx`AND ts >= ${since}::timestamptz` : tx``}
    ORDER BY ts DESC, id DESC LIMIT ${n}`);
  return { status: 200, body: { entries: rows } };
}
