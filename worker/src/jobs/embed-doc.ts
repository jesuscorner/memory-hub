// src/jobs/embed-doc.ts — embedding of the coarse representation (summary or first chunk)
import type postgres from "postgres";
import { embed, vec } from "../ollama.ts";
import { env } from "../db.ts";

export async function embedDoc(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const docs = await tx<Array<{ summary: string | null; first: string | null }>>`
    SELECT
      COALESCE(summary_long, summary_medium, summary_short) AS summary,
      (SELECT content FROM document_chunks
        WHERE document_id = ${payload.document_id} AND chunk_index = 0 LIMIT 1) AS first
    FROM documents WHERE id = ${payload.document_id}
  `;
  if (docs.length === 0) return;
  const repr = docs[0].summary ?? docs[0].first;
  if (!repr) return;
  const v = await embed(repr);
  await tx`
    INSERT INTO document_embeddings (document_id, model, embedding)
    VALUES (${payload.document_id}, ${env.embedModel}, ${vec(v)}::vector)
    ON CONFLICT (document_id) DO UPDATE
      SET model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()
  `;
}
