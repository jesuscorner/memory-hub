// src/audit.ts — audit log writer (runs inside the request scope; audit_log has RLS)
import type postgres from "postgres";
import type { Scope } from "./db.ts";
import { createHash } from "node:crypto";

export async function audit(
  tx: postgres.TransactionSql,
  scope: Scope,
  action: string,
  targetType: string,
  targetId: string,
  payload?: unknown,
): Promise<void> {
  const payloadHash = payload
    ? createHash("sha256").update(JSON.stringify(payload)).digest("hex")
    : null;
  await tx`
    INSERT INTO audit_log (
      actor_user, actor_agent, tenant_id, workspace_id,
      action, target_type, target_id, payload_hash, metadata
    ) VALUES (
      ${scope.userId}, ${scope.agentId}, ${scope.tenantId}, ${scope.workspaceId},
      ${action}, ${targetType}, ${targetId}, ${payloadHash},
      ${payload ? JSON.stringify(payload) : null}
    )
  `;
}
