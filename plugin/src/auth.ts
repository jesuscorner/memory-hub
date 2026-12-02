// src/auth.ts — bearer-token authentication and request scope resolution.
// The identity rules themselves live in identity.ts (pure, unit tested).
import { createHash, timingSafeEqual } from "node:crypto";
import { sql, type Scope } from "./db.ts";
import { config } from "./config.ts";
import { AuthError, isReadOnlyRequest, resolveAgentId, resolveWorkspaceId, type TokenClaims } from "./identity.ts";
import { rateLimiter } from "./ratelimit.ts";

export { AuthError } from "./identity.ts";

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Constant-time comparison of two secrets (compares their SHA-256 digests). */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a), "hex");
  const y = Buffer.from(sha256(b), "hex");
  return timingSafeEqual(x, y);
}

/** Client address per request, filled by the HTTP server (index.ts). */
export const clientAddress = new WeakMap<Request, string>();

async function resolveToken(token: string): Promise<TokenClaims> {
  if (sameSecret(token, config.bootstrapAdminToken)) {
    return { tokenId: "bootstrap", tenantId: "default", userId: "system", isAdmin: true, boundWorkspaceId: null, boundAgentId: null };
  }
  const rows = await sql<
    Array<{ id: string; tenant_id: string; user_id: string | null; is_admin: boolean; workspace_id: string | null; agent_id: string | null; expires_at: Date | string | null }>
  >`
    SELECT id::text, tenant_id, user_id, is_admin, workspace_id, agent_id, expires_at
    FROM api_tokens
    WHERE token_hash = ${sha256(token)}
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw new AuthError(401, "invalid token");
  return {
    tokenId: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id ?? "system",
    isAdmin: row.is_admin,
    boundWorkspaceId: row.workspace_id,
    boundAgentId: row.agent_id,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
  };
}

async function isMainAgent(workspaceId: string, agentId: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM agents WHERE workspace_id = ${workspaceId} AND id = ${agentId} AND is_main = true LIMIT 1`;
  return rows.length > 0;
}

async function verifyBearer(req: Request): Promise<TokenClaims> {
  const ip = clientAddress.get(req) ?? "unknown";
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (!m) throw new AuthError(401, "missing or malformed Authorization header");

  // Every token is looked up (an indexed read, never a write). A client that
  // keeps presenting invalid tokens gets 429 instead of 401 until its budget
  // refills. Valid tokens are never blocked, so a flood of bad tokens from a
  // shared address (NAT, proxy, docker bridge) cannot lock legitimate clients out.
  let claims: TokenClaims;
  try {
    claims = await resolveToken(m[1]);
  } catch (e) {
    if (e instanceof AuthError && e.status === 401) {
      rateLimiter.recordAuthFailure(ip);
      if (rateLimiter.authBlocked(ip)) throw new AuthError(429, "too many failed authentication attempts", 60);
    }
    throw e;
  }

  const rl = rateLimiter.checkToken(claims.tokenId, claims.isAdmin, req.method);
  if (!rl.allowed) throw new AuthError(429, "rate_limit_exceeded", rl.retryAfter);
  return claims;
}

/**
 * Tenant-level admin endpoints (/admin/*, /audit). X-Workspace-Id is optional
 * here, so the admin of a brand-new tenant can create its first workspace;
 * when present it must belong to the token's tenant. A workspace-bound admin
 * token always acts in its workspace, and the handlers in api/admin.ts confine
 * it to that workspace (scope.boundWorkspaceId).
 */
export async function authenticateTenantAdmin(req: Request): Promise<Scope> {
  const claims = await verifyBearer(req);
  if (!claims.isAdmin) throw new AuthError(403, "admin only");
  let workspaceId = claims.boundWorkspaceId ?? "";
  if (req.headers.get("x-workspace-id")?.trim() || claims.boundWorkspaceId) {
    workspaceId = req.headers.get("x-workspace-id")?.trim()
      ? resolveWorkspaceId(claims, req.headers.get("x-workspace-id"))
      : (claims.boundWorkspaceId as string);
    const ws = await sql`SELECT 1 FROM workspaces WHERE id = ${workspaceId} AND tenant_id = ${claims.tenantId} LIMIT 1`;
    if (!ws.length) throw new AuthError(403, "workspace is not in token tenant");
  }
  return {
    tenantId: claims.tenantId,
    userId: claims.userId,
    workspaceId,
    agentId: claims.boundAgentId ?? "admin",
    isAdmin: true,
    tokenId: claims.tokenId,
    boundWorkspaceId: claims.boundWorkspaceId,
    boundAgentId: claims.boundAgentId,
    expiresAt: claims.expiresAt ?? null,
  };
}

export async function authenticate(req: Request): Promise<Scope> {
  const claims = await verifyBearer(req);
  const workspaceId = resolveWorkspaceId(claims, req.headers.get("x-workspace-id"));
  const workspace = await sql`SELECT 1 FROM workspaces WHERE id = ${workspaceId} AND tenant_id = ${claims.tenantId} LIMIT 1`;
  if (!workspace.length) throw new AuthError(403, "workspace is not in token tenant");
  if (!claims.isAdmin) {
    const member = await sql<Array<{ role: string }>>`
      SELECT role FROM workspace_members
      WHERE workspace_id = ${workspaceId} AND user_id = ${claims.userId}
      LIMIT 1
    `;
    if (member.length === 0) throw new AuthError(403, "user is not a member of workspace");
    // Members with role "reader" may read and search, never write.
    if (member[0].role === "reader" && !isReadOnlyRequest(req.method, new URL(req.url).pathname)) {
      throw new AuthError(403, "read-only member");
    }
  }

  const agentId = await resolveAgentId(claims, workspaceId, req.headers.get("x-agent-id"), isMainAgent);

  return {
    tenantId: claims.tenantId,
    userId: claims.userId,
    workspaceId,
    agentId,
    projectId: req.headers.get("x-project-id") || null,
    sessionId: req.headers.get("x-session-id") || null,
    isAdmin: claims.isAdmin,
    tokenId: claims.tokenId,
    boundWorkspaceId: claims.boundWorkspaceId,
    boundAgentId: claims.boundAgentId,
    expiresAt: claims.expiresAt ?? null,
  };
}
