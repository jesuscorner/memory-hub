// src/api/governance.ts — memory override, conflict listing, entity graph and
// proactive context. Review (truth_status) and delete live in memories.ts.
import { withScope, type Scope } from "../db.ts";
import { audit } from "../audit.ts";
import { scanContent } from "../pii-scanner.ts";

/**
 * Replaces a memory with corrected content: the old row is superseded and a new
 * verified row is inserted. Admin only, audited, and the new content goes
 * through the same PII scanner as POST /memories.
 */
export async function overrideMemory(
  scope: Scope,
  memoryId: string,
  content: unknown,
  reasonInput: unknown,
) {
  if (!scope.isAdmin) return { status: 403, body: { error: "admin required" } };
  if (typeof content !== "string" || !content.trim()) return { status: 400, body: { error: "content is required" } };
  if (typeof reasonInput !== "string" || !reasonInput.trim()) return { status: 400, body: { error: "reason is required" } };
  const reason = reasonInput.trim().slice(0, 1000);
  const pii = scanContent(content);
  if (!pii.safe && pii.blocked_reason) {
    return { status: 400, body: { error: pii.blocked_reason, findings: pii.findings } };
  }
  const newContent = pii.redacted_content || content;
  return withScope(scope, async (tx) => {
    const [superseded] = await tx<Array<{ id: string; workspace_id: string; tenant_id: string; agent_id: string; type: string; memory_class: string; origin: string; scope: string }>>`
      UPDATE memories
      SET status = 'superseded'::memory_status,
          manual_override = true,
          review_note = ${reason}
      WHERE id = ${memoryId}::uuid
        AND workspace_id = ${scope.workspaceId}
        AND status = 'active'::memory_status
      RETURNING id::text, workspace_id, tenant_id, agent_id, type, memory_class::text, origin::text, scope::text
    `;

    if (!superseded) {
      return { status: 404, body: { error: "memory not found or not active" } };
    }

    const [newMem] = await tx<Array<{ id: string }>>`
      INSERT INTO memories (tenant_id, workspace_id, agent_id, scope, type, content, content_hash,
                             origin, status, truth_status, manual_override, superseded_by,
                             memory_class, reviewed_at, reviewed_by, review_note)
      VALUES (
        ${superseded.tenant_id}, ${superseded.workspace_id}, ${superseded.agent_id},
        ${superseded.scope}::memory_scope, ${superseded.type}, ${newContent},
        md5(${newContent}), ${superseded.origin}::memory_origin,
        'active'::memory_status, 'verified'::memory_truth_status, true,
        ${superseded.id}::uuid, ${superseded.memory_class}::memory_class,
        now(), ${scope.userId}, ${reason}
      )
      RETURNING id::text
    `;

    await audit(tx, scope, "memory.override", "memory", newMem.id, {
      old_id: superseded.id,
      reason,
      pii_redacted: newContent !== content,
    });
    return { status: 200, body: { ok: true, old_id: superseded.id, new_id: newMem.id } };
  });
}

export async function listConflicts(scope: Scope) {
  const conflicts = await withScope(scope, (tx) => tx`
    SELECT m.id::text, m.content, m.conflict_with::text,
           m.workspace_id, m.agent_id, m.created_at::text
    FROM memories m
    WHERE m.workspace_id = ${scope.workspaceId}
      AND m.status = 'conflict_pending'::memory_status
    ORDER BY m.created_at DESC
    LIMIT 50
  `);
  return { status: 200, body: { conflicts } };
}

export async function getEntityGraph(scope: Scope, limit = 50) {
  const lim = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 500) : 50;
  return await withScope(scope, async (tx) => {
    const entities = await tx`
      SELECT id::text, entity_type, canonical_name, mention_count, last_seen_at::text
      FROM entities
      WHERE workspace_id = ${scope.workspaceId}
      ORDER BY mention_count DESC
      LIMIT ${lim}
    `;
    const relations = await tx`
      SELECT er.src_entity::text, er.dst_entity::text, er.relation_type, er.confidence
      FROM entity_relations er
      JOIN entities e1 ON e1.id = er.src_entity
      WHERE e1.workspace_id = ${scope.workspaceId}
      LIMIT ${lim * 2}
    `;
    return {
      status: 200,
      body: { nodes: entities, edges: relations, total_nodes: entities.length, total_edges: relations.length },
    };
  });
}

export async function getProactiveContext(scope: Scope, query: string) {
  return await withScope(scope, async (tx) => {
    const recentSummaries = await tx`
      SELECT id::text, summary_level, topic, summary_text, key_facts, period_start::text, importance
      FROM memory_summaries
      WHERE workspace_id = ${scope.workspaceId}
        AND (agent_id = ${scope.agentId} OR agent_id IS NULL)
        ${scope.projectId ? tx`AND (topic = ${`project:${scope.projectId}`} OR topic IS NULL)` : tx``}
      ORDER BY
        CASE summary_level
          WHEN 'topic' THEN 1
          WHEN 'daily' THEN 2
          WHEN 'weekly' THEN 3
          WHEN 'monthly' THEN 4
        END,
        importance DESC,
        period_start DESC
      LIMIT 10
    `;
    const topEntities = await tx`
      SELECT id::text, canonical_name, entity_type, mention_count
      FROM entities
      WHERE workspace_id = ${scope.workspaceId}
      ORDER BY mention_count DESC
      LIMIT 20
    `;
    return {
      status: 200,
      body: { summaries: recentSummaries, top_entities: topEntities, query_hint: query },
    };
  });
}
