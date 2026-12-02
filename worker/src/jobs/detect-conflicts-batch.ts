// src/jobs/detect-conflicts-batch.ts
// Periodic sampled conflict detection. Replaces per-embedding enqueue.
import { sql } from "../db.ts";
import { detectConflict } from "./detect-conflict.ts";

const DEFAULT_LIMIT = 24;

export async function detectConflictsBatch(
  _tx: unknown,
  payload: { workspace_id?: string; limit?: number } = {},
): Promise<void> {
  const limit = Math.min(Math.max(payload.limit ?? DEFAULT_LIMIT, 1), 80);
  const rows = await sql<Array<{ id: string }>>`
    SELECT m.id::text
    FROM memories m
    JOIN memory_embeddings e ON e.memory_id = m.id
    WHERE m.status = 'active'
      AND m.type = 'fact'
      AND (${payload.workspace_id ?? null}::text IS NULL OR m.workspace_id = ${payload.workspace_id ?? null})
      AND NOT EXISTS (
        SELECT 1 FROM memory_relations r
        WHERE r.kind = 'contradicts' AND (r.src_memory = m.id OR r.dst_memory = m.id)
      )
    ORDER BY m.created_at DESC
    LIMIT ${limit}
  `;
  let n = 0;
  for (const row of rows) {
    await detectConflict(sql, { memory_id: row.id });
    n += 1;
  }
  console.log(`[detect-conflicts-batch] judged=${n}`);
}
