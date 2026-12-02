// src/jobs/extract-text.ts
import type postgres from "postgres";
import { readFile } from "node:fs/promises";
import { tikaText, tikaMeta } from "../tika.ts";

export async function extractText(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const docs = await tx<
    Array<{ id: string; blob_path: string; mime_type: string | null; filename: string }>
  >`
    SELECT id::text, blob_path, mime_type, filename FROM documents WHERE id = ${payload.document_id}
  `;
  if (docs.length === 0) throw new Error(`document ${payload.document_id} not found`);
  const doc = docs[0];

  await tx`UPDATE documents SET status = 'extracting' WHERE id = ${doc.id}`;
  const bytes = await readFile(doc.blob_path);
  const text = await tikaText(bytes, doc.mime_type);
  const meta = await tikaMeta(bytes, doc.mime_type).catch((): Record<string, unknown> => ({}));
  const lang = typeof meta["language"] === "string" ? meta["language"] : null;

  // The text is stored temporarily so the next job can use it.
  await tx`UPDATE documents SET status = 'classifying', language = ${lang} WHERE id = ${doc.id}`;

  // Chain to the next job with the text. To avoid moving MBs of JSON,
  // the text is stored at chunk_index=-1 as staging.
  await tx`
    INSERT INTO document_chunks (document_id, chunk_index, content)
    VALUES (${doc.id}, -1, ${text})
    ON CONFLICT (document_id, chunk_index) DO UPDATE SET content = EXCLUDED.content
  `;

  await tx`
    INSERT INTO ingestion_jobs (kind, payload)
    VALUES ('classify', ${JSON.stringify({ document_id: doc.id })}::jsonb)
  `;
}
