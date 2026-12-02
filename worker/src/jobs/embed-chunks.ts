// src/jobs/embed-chunks.ts
import type postgres from "postgres";
import { embedBatch, vec } from "../ollama.ts";
import { env } from "../db.ts";

export async function embedChunks(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const chunks = await tx<Array<{ id: string; content: string }>>`
    SELECT c.id::text, c.content
    FROM document_chunks c
    LEFT JOIN document_chunk_embeddings e ON e.chunk_id = c.id
    WHERE c.document_id = ${payload.document_id}
      AND c.chunk_index >= 0
      AND e.chunk_id IS NULL
    ORDER BY c.chunk_index
  `;

  const BATCH = env.embedBatchSize;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const slice = chunks.slice(i, i + BATCH);
    const vectors = await embedBatch(slice.map((c) => c.content));
    for (let k = 0; k < slice.length; k++) {
      const c = slice[k];
      const v = vectors[k];
      await tx`
        INSERT INTO document_chunk_embeddings (chunk_id, model, dim, embedding)
        VALUES (${c.id}, ${env.embedModel}, ${env.embedDim}, ${vec(v)}::vector)
        ON CONFLICT (chunk_id) DO UPDATE
          SET model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()
      `;
    }
  }

  // Once all chunks are embedded, mark the document as enriching and chain extract_facts.
  const remaining = await tx<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM document_chunks c
    LEFT JOIN document_chunk_embeddings e ON e.chunk_id = c.id
    WHERE c.document_id = ${payload.document_id} AND c.chunk_index >= 0 AND e.chunk_id IS NULL
  `;
  if (remaining[0].n === 0) {
    const docs = await tx<Array<{ filename: string }>>`
      SELECT filename FROM documents WHERE id = ${payload.document_id}
    `;
    const filename = docs[0]?.filename ?? "";
    // Documents mirrored from external libraries (e.g. transcript collections) can
    // opt out of automatic fact extraction via SKIP_FACT_EXTRACTION_PREFIXES.
    const skipPrefixes = (process.env.SKIP_FACT_EXTRACTION_PREFIXES ?? "")
      .split(",").map((p) => p.trim()).filter(Boolean);
    if (skipPrefixes.some((p) => filename.startsWith(p))) {
      await tx`UPDATE documents SET status = 'ready' WHERE id = ${payload.document_id}`;
      return;
    }
    await tx`UPDATE documents SET status = 'enriching' WHERE id = ${payload.document_id}`;
    await tx`
      INSERT INTO ingestion_jobs (kind, payload)
      VALUES ('extract_facts', ${JSON.stringify({ document_id: payload.document_id })}::jsonb)
    `;
  }
}
