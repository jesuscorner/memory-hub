// src/db.ts — Postgres client with per-request scoping (RLS)
import postgres from "postgres";
import { config } from "./config.ts";

// The API connects as memory_hub_api (sql/028): a LOGIN role without SUPERUSER
// or BYPASSRLS that owns no table, so Row Level Security applies to every query.
export const sql = postgres(config.databaseUrl, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
});

export interface Scope {
  userId: string;
  workspaceId: string;
  agentId: string;
  projectId?: string | null;
  sessionId?: string | null;
  isAdmin: boolean;
  tenantId: string;
  /** api_tokens.id, or "bootstrap" for BOOTSTRAP_ADMIN_TOKEN. */
  tokenId?: string;
  /** Workspace / agent the token is bound to (null or absent = unbound). */
  boundWorkspaceId?: string | null;
  boundAgentId?: string | null;
  /** When the caller's token expires (ISO), null or absent = never. */
  expiresAt?: string | null;
}

/**
 * Runs fn in a transaction with the request scope set as transaction-local
 * settings (set_config(..., true)), which the RLS policies read.
 * Every read or write of a table with RLS MUST go through here.
 */
export async function withScope<T>(
  scope: Scope,
  fn: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${scope.tenantId}, true),
                    set_config('app.user_id', ${scope.userId}, true),
                    set_config('app.workspace_id', ${scope.workspaceId}, true),
                    set_config('app.agent_id', ${scope.agentId}, true),
                    set_config('app.project_id', ${scope.projectId ?? ""}, true),
                    set_config('app.session_id', ${scope.sessionId ?? ""}, true),
                    set_config('app.is_admin', ${scope.isAdmin ? "true" : "false"}, true)`;
    return await fn(tx);
  })) as T;
}
