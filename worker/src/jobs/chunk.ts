// src/jobs/chunk.ts — simple semantic chunker (by paragraphs / size)
import type postgres from "postgres";

const TARGET_TOKENS = 800; // ~3200 chars
const OVERLAP_TOKENS = 120;
const CHARS_PER_TOKEN = 4;

function chunkText(text: string): string[] {
  const targetChars = TARGET_TOKENS * CHARS_PER_TOKEN;
  const overlapChars = OVERLAP_TOKENS * CHARS_PER_TOKEN;
  // First by double newlines (\n\n), then by single ones if paragraphs are huge.
  const paragraphs = text
    .split(/\n{2,}/)
    .flatMap((p) => (p.length > targetChars * 2 ? p.split(/\n/) : [p]))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const chunks: string[] = [];
  let buf = "";
  for (const p of paragraphs) {
    if (buf.length + p.length + 2 > targetChars && buf.length > 0) {
      chunks.push(buf);
      // Overlap: last N chars of the previous chunk
      buf = buf.slice(-overlapChars) + "\n\n" + p;
    } else {
      buf = buf ? buf + "\n\n" + p : p;
    }
  }
  if (buf.length > 0) chunks.push(buf);
  return chunks;
}

export async function chunk(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const stagings = await tx<Array<{ content: string }>>`
    SELECT content FROM document_chunks
    WHERE document_id = ${payload.document_id} AND chunk_index = -1
  `;
  if (stagings.length === 0) throw new Error("no staging text");
  const text = stagings[0].content;

  const chunks = chunkText(text);

  // Delete staging and previous chunks (idempotent across retries)
  await tx`DELETE FROM document_chunks WHERE document_id = ${payload.document_id}`;

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    await tx`
      INSERT INTO document_chunks (document_id, chunk_index, content, token_count)
      VALUES (${payload.document_id}, ${i}, ${c}, ${Math.ceil(c.length / CHARS_PER_TOKEN)})
    `;
  }

  await tx`UPDATE documents SET status = 'embedding' WHERE id = ${payload.document_id}`;

  await tx`
    INSERT INTO ingestion_jobs (kind, payload)
    VALUES ('embed_chunks', ${JSON.stringify({ document_id: payload.document_id })}::jsonb),
           ('embed_doc', ${JSON.stringify({ document_id: payload.document_id })}::jsonb)
  `;
}
