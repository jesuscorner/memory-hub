// src/identity.ts — pure rules that turn a verified token plus request headers
// into a workspace and an agent identity. No I/O here, so the rules are unit
// tested in isolation (test/identity.test.ts); auth.ts supplies the lookups.
//
// Model
//   * A token belongs to one tenant and one user, and may be bound to a
//     workspace and to an agent of that workspace (api_tokens.workspace_id /
//     agent_id).
//   * Bound agent: X-Agent-Id must be omitted or equal the bound agent.
//   * Unbound, non-admin token: X-Agent-Id is optional and defaults to
//     DEFAULT_AGENT_ID. Such a token may NOT act as an agent flagged is_main
//     (main agents read every agent's private memories), and may not use a
//     personal "user:<id>" agent other than its own user's.
//   * Admin tokens may act as any agent of a workspace in their tenant.
//   Agent-private isolation is therefore a security boundary only between
//   agent-bound tokens; with unbound tokens the agent id is a label.

export const DEFAULT_AGENT_ID = "default";
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class AuthError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

export interface TokenClaims {
  tokenId: string;
  tenantId: string;
  userId: string;
  isAdmin: boolean;
  boundWorkspaceId: string | null;
  boundAgentId: string | null;
  /** ISO timestamp when the token expires; null or absent = never. */
  expiresAt?: string | null;
}

function header(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

/** Validates X-Workspace-Id syntactically and against a workspace-bound token. */
export function resolveWorkspaceId(claims: TokenClaims, rawHeader: string | null | undefined): string {
  const ws = header(rawHeader);
  if (!ws) throw new AuthError(400, "missing X-Workspace-Id header");
  if (!ID_RE.test(ws)) throw new AuthError(400, "invalid X-Workspace-Id header");
  if (claims.boundWorkspaceId && claims.boundWorkspaceId !== ws) {
    throw new AuthError(403, "token is bound to another workspace");
  }
  return ws;
}

/**
 * Decides the agent a request acts as. `isMainAgent(ws, id)` reports whether
 * the agent is registered with is_main = true in that workspace.
 */
export async function resolveAgentId(
  claims: TokenClaims,
  workspaceId: string,
  rawHeader: string | null | undefined,
  isMainAgent: (workspaceId: string, agentId: string) => Promise<boolean>,
): Promise<string> {
  const requested = header(rawHeader);
  if (requested !== null && !ID_RE.test(requested)) throw new AuthError(400, "invalid X-Agent-Id header");

  if (claims.boundAgentId) {
    if (requested !== null && requested !== claims.boundAgentId) {
      throw new AuthError(403, "token is bound to another agent");
    }
    return claims.boundAgentId;
  }
  if (claims.isAdmin) return requested ?? DEFAULT_AGENT_ID;

  const agentId = requested ?? DEFAULT_AGENT_ID;
  if (agentId.startsWith("user:") && agentId !== `user:${claims.userId}`) {
    throw new AuthError(403, "personal agent of another user");
  }
  if (await isMainAgent(workspaceId, agentId)) {
    throw new AuthError(403, "acting as a main agent requires a token bound to that agent");
  }
  return agentId;
}

// POST endpoints that only read. Everything else that is not GET/HEAD writes.
const READ_ONLY_POSTS: RegExp[] = [
  /^\/memories\/search$/,
  /^\/search$/,
  /^\/context\/pack$/,
  /^\/episodes\/search$/,
  /^\/topics\/search$/,
  /^\/datasets\/[^/]+\/query$/,
  /^\/scan\/pii$/,
];

/** True when a request cannot change data; workspace members with role "reader" are limited to these. */
export function isReadOnlyRequest(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return true;
  return m === "POST" && READ_ONLY_POSTS.some((re) => re.test(path));
}

/** An agent may only list what another agent can see if it is that agent or an admin. */
export function canActForAgent(scope: { agentId: string; isAdmin: boolean }, agentId: string): boolean {
  return scope.isAdmin || scope.agentId === agentId;
}
