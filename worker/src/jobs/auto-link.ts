// src/jobs/auto-link.ts — finds similar memories and creates relations
import type postgres from "postgres";
import { vec } from "../ollama.ts";

const SIM_RELATED = 0.85;
const SIM_DUPLICATE = 0.95;

export async function autoLink(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  // For each memory derived from the doc, find the top-3 similar ones.
  // Generated relations are marked detected_by='auto' so the plugin
  // can filter low-confidence results if the caller does not ask for them.
  const newMems = await tx<Array<{ id: string; workspace_id: string; tenant_id: string }>>`
    SELECT m.id::text, m.workspace_id, m.tenant_id FROM memories m
    JOIN document_facts f ON f.memory_id = m.id
    WHERE f.document_id = ${payload.document_id}
  `;

  let linked = 0;
  for (const mem of newMems) {
    const emb = await tx<Array<{ embedding: string }>>`
      SELECT embedding::text FROM memory_embeddings WHERE memory_id = ${mem.id}
    `;
    if (emb.length === 0) continue;

    const similar = await tx<Array<{ id: string; sim: number }>>`
      SELECT m.id::text, 1 - (e.embedding <=> ${emb[0].embedding}::vector) AS sim
      FROM memories m
      JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.workspace_id = ${mem.workspace_id}
        AND m.id <> ${mem.id}
        AND m.status = 'active'
      ORDER BY e.embedding <=> ${emb[0].embedding}::vector
      LIMIT 3
    `;

    for (const s of similar) {
      const kind = s.sim >= SIM_DUPLICATE ? "duplicate_of" : s.sim >= SIM_RELATED ? "related" : null;
      if (!kind) continue;
      await tx`
        INSERT INTO memory_relations (src_memory, dst_memory, kind, confidence, detected_by, tenant_id, workspace_id)
        VALUES (${mem.id}, ${s.id}, ${kind}::relation_kind, ${s.sim}, 'auto', ${mem.tenant_id}, ${mem.workspace_id})
        ON CONFLICT DO NOTHING
      `;
      linked++;
    }
  }
  console.log(`[auto-link] processed ${newMems.length} memories, ${linked} relations`);
}
