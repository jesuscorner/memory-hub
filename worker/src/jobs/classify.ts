import { documentClassification } from '../classification-schema.ts';
// src/jobs/classify.ts — classification + language + summaries (LLM)
import type postgres from "postgres";
import { generate } from "../ollama.ts";
import { env } from "../db.ts";

const SYSTEM = `You are a document classifier. Return ONLY a JSON object with the keys:
- "doc_class": one of [requisitos, financiero, legal, codigo, email, factura, contrato, manual, otro] (fixed Spanish labels: requirements, financial, legal, code, email, invoice, contract, manual, other)
- "language": ISO 639-1 code (e.g. "es", "en")
- "summary_short": one sentence
- "summary_medium": one paragraph (max 80 words)
- "summary_long": extended version (max 300 words)`;

export async function classify(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const stagings = await tx<Array<{ content: string }>>`
    SELECT content FROM document_chunks
    WHERE document_id = ${payload.document_id} AND chunk_index = -1
  `;
  if (stagings.length === 0) throw new Error("no staging text");
  const text = stagings[0].content.slice(0, 12000);

  let parsed: {
    doc_class?: string;
    language?: string;
    summary_short?: string;
    summary_medium?: string;
    summary_long?: string;
  } = {};
  try {
    const raw = await generate(env.classifierModel, text, { format: "json", system: SYSTEM });
    parsed = documentClassification(JSON.parse(raw));
  } catch (e) {
    console.warn(`[classify] LLM failed: ${(e as Error).message}, marking as 'otro'`);
    parsed = { doc_class: "otro" };
  }

  await tx`
    UPDATE documents
    SET status = 'chunking',
        doc_class = ${parsed.doc_class ?? "otro"},
        language = COALESCE(${parsed.language ?? null}, language),
        summary_short = ${parsed.summary_short ?? null},
        summary_medium = ${parsed.summary_medium ?? null},
        summary_long = ${parsed.summary_long ?? null}
    WHERE id = ${payload.document_id}
  `;

  await tx`
    INSERT INTO ingestion_jobs (kind, payload)
    VALUES ('chunk', ${JSON.stringify({ document_id: payload.document_id })}::jsonb)
  `;
}
