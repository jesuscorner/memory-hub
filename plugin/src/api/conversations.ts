// Durable writes: the parent lock serializes index allocation and close transitions.
import { withScope, type Scope } from "../db.ts";

interface CreateConversationBody {
  external_id?: string; title?: string; project_id?: string | null; session_id?: string | null;
}
export async function createConversation(scope: Scope, body: CreateConversationBody) {
  if (body.external_id !== undefined && (typeof body.external_id !== 'string' || !body.external_id.trim() || body.external_id.length > 1024)) {
    return { status: 400, body: { error: 'invalid external_id' } };
  }
  const result = await withScope(scope, async (tx) => {
    const rows = await tx`
      INSERT INTO conversations (tenant_id, workspace_id, agent_id, user_id, external_id, title, project_id, session_id)
      VALUES (${scope.tenantId}, ${scope.workspaceId}, ${scope.agentId}, ${scope.userId},
        ${body.external_id ?? null}, ${body.title ?? null}, ${body.project_id ?? scope.projectId ?? null},
        ${body.session_id ?? scope.sessionId ?? null})
      ON CONFLICT (workspace_id, external_id) DO UPDATE
        SET title = COALESCE(EXCLUDED.title, conversations.title),
            project_id = COALESCE(EXCLUDED.project_id, conversations.project_id),
            session_id = COALESCE(EXCLUDED.session_id, conversations.session_id)
      RETURNING id::text, project_id, session_id
    `;
    const row = rows[0];
    const next = await tx`SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_index FROM conversation_turns WHERE conversation_id = ${row.id}`;
    return { ...row, next_index: next[0].next_index };
  });
  return { status: 201, body: result };
}

interface AppendTurnBody {
  turn_index?: number; event_id?: string;
  role: "system" | "user" | "assistant" | "tool"; content: string;
  tool_name?: string; tool_payload?: unknown; tokens_in?: number; tokens_out?: number; model?: string;
}
export async function appendTurn(scope: Scope, conversationId: string, body: AppendTurnBody) {
  if (!['system', 'user', 'assistant', 'tool'].includes(body.role) || typeof body.content !== 'string'
    || (body.event_id === undefined && body.turn_index === undefined)
    || (body.event_id !== undefined && (typeof body.event_id !== 'string' || !body.event_id.trim() || body.event_id.length > 1024))
    || (body.turn_index !== undefined && (!Number.isSafeInteger(body.turn_index) || body.turn_index < 0))) {
    return { status: 400, body: { error: 'role, content and event_id or nonnegative turn_index are required' } };
  }
  return withScope(scope, async (tx) => {
    const parent = await tx`SELECT id FROM conversations WHERE id = ${conversationId} AND workspace_id = ${scope.workspaceId} FOR UPDATE`;
    if (!parent.length) return { status: 404, body: { error: 'conversation not found' } };
    const prior = body.event_id !== undefined
      ? await tx`SELECT id::text, turn_index, role::text, content, tool_name, tool_payload FROM conversation_turns WHERE conversation_id = ${conversationId} AND event_id = ${body.event_id}`
      : await tx`SELECT id::text, turn_index, role::text, content, tool_name, tool_payload FROM conversation_turns WHERE conversation_id = ${conversationId} AND turn_index = ${body.turn_index!}`;
    if (prior.length) {
      const row = prior[0];
      if (row.role !== body.role || row.content !== body.content || row.tool_name !== (body.tool_name ?? null)
        || JSON.stringify(row.tool_payload) !== JSON.stringify(body.tool_payload ?? null)) {
        return { status: 409, body: { error: 'turn identity already contains different content' } };
      }
      return { status: 200, body: { id: row.id, turn_index: row.turn_index, duplicate: true } };
    }
    // New event clients never select an index; legacy indexed clients remain compatible.
    const next = await tx`SELECT COALESCE(MAX(turn_index), -1) + 1 AS n FROM conversation_turns WHERE conversation_id = ${conversationId}`;
    const index = body.event_id !== undefined ? next[0].n : body.turn_index!;
    const rows = await tx`
      INSERT INTO conversation_turns (conversation_id, turn_index, event_id, role, content, tool_name, tool_payload, tokens_in, tokens_out, model)
      VALUES (${conversationId}, ${index}, ${body.event_id ?? null}, ${body.role}::turn_role, ${body.content},
        ${body.tool_name ?? null}, ${body.tool_payload !== undefined ? tx.json(JSON.parse(JSON.stringify(body.tool_payload))) : null},
        ${body.tokens_in ?? null}, ${body.tokens_out ?? null}, ${body.model ?? null})
      RETURNING id::text, turn_index
    `;
    // A new turn resumes a previously closed session; the next close enqueues enrichment.
    await tx`UPDATE conversations SET ended_at = NULL WHERE id = ${conversationId}`;
    return { status: 201, body: { ...rows[0], duplicate: false } };
  });
}

export async function closeConversation(scope: Scope, conversationId: string) {
  return withScope(scope, async (tx) => {
    const parent = await tx`SELECT id, ended_at FROM conversations WHERE id = ${conversationId} AND workspace_id = ${scope.workspaceId} FOR UPDATE`;
    if (!parent.length) return { status: 404, body: { error: 'conversation not found' } };
    if (parent[0].ended_at === null) {
      await tx`UPDATE conversations SET ended_at = now() WHERE id = ${conversationId}`;
      await tx`INSERT INTO ingestion_jobs (kind, payload)
        VALUES ('summarize_conversation', ${tx.json({ conversation_id: conversationId })}),
        ('extract_memories_from_turns', ${tx.json({ conversation_id: conversationId })})`;
    }
    return { status: 200, body: { ok: true, already_closed: parent[0].ended_at !== null } };
  });
}

export async function listTurns(scope: Scope, conversationId: string) {
  return withScope(scope, async (tx) => {
    const parent = await tx`SELECT id FROM conversations WHERE id = ${conversationId} AND workspace_id = ${scope.workspaceId}`;
    if (!parent.length) return { status: 404, body: { error: 'conversation not found' } };
    const rows = await tx`SELECT id::text, turn_index, event_id, role::text, content, tool_name, tokens_in, tokens_out,
      model, created_at, extraction_status::text FROM conversation_turns WHERE conversation_id = ${conversationId} ORDER BY turn_index`;
    return { status: 200, body: { turns: rows } };
  });
}
