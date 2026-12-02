// src/jobs/reembed.ts — selective embedding re-ingestion, in small batches
//
// Design: each job processes a SMALL BATCH (REEMBED_BATCH = 10) and self-chains
// if more targets remain. This avoids:
//   - Long transactions (>15 min) that corrupt postgres.js
//   - Hogging slots for hours
// Each item is persisted outside a transaction so a mid-way failure does not lose work.
import { sql, env } from "../db.ts";
import { embedBatch, vec } from "../ollama.ts";

const REEMBED_BATCH = parseInt(process.env.REEMBED_BATCH ?? "10", 10);

export async function reembed(
  _tx: unknown,
  payload: { kind: "memories" | "chunks"; ids?: string[] },
) {
  if (payload.kind === "memories") {
    const targets = await sql<Array<{ id: string; content: string }>>`
      SELECT m.id::text, m.content FROM memories m
      LEFT JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.status = 'active'
        AND (e.memory_id IS NULL OR e.model <> ${env.embedModel})
        ${payload.ids ? sql`AND m.id = ANY(${payload.ids}::uuid[])` : sql``}
      LIMIT ${REEMBED_BATCH}
    `;
    if (targets.length > 0) {
      const vectors = await embedBatch(targets.map((t) => t.content));
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const v = vectors[i];
        await sql`
          INSERT INTO memory_embeddings (memory_id, model, dim, embedding)
          VALUES (${t.id}, ${env.embedModel}, ${env.embedDim}, ${vec(v)}::vector)
          ON CONFLICT (memory_id) DO UPDATE
            SET model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()
        `;
      }
    }
    if (targets.length === REEMBED_BATCH) {
      await sql`
        INSERT INTO ingestion_jobs (kind, payload)
        VALUES ('reembed', '{"kind":"memories"}'::jsonb)
      `;
    }
  } else {
    const targets = await sql<Array<{ id: string; content: string }>>`
      SELECT c.id::text, c.content FROM document_chunks c
      LEFT JOIN document_chunk_embeddings e ON e.chunk_id = c.id
      WHERE c.chunk_index >= 0 AND (e.chunk_id IS NULL OR e.model <> ${env.embedModel})
      LIMIT ${REEMBED_BATCH}
    `;
    if (targets.length > 0) {
      const vectors = await embedBatch(targets.map((t) => t.content));
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const v = vectors[i];
        await sql`
          INSERT INTO document_chunk_embeddings (chunk_id, model, dim, embedding)
          VALUES (${t.id}, ${env.embedModel}, ${env.embedDim}, ${vec(v)}::vector)
          ON CONFLICT (chunk_id) DO UPDATE
            SET model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()
        `;
      }
    }
    if (targets.length === REEMBED_BATCH) {
      await sql`
        INSERT INTO ingestion_jobs (kind, payload)
        VALUES ('reembed', '{"kind":"chunks"}'::jsonb)
      `;
    }
  }
}
