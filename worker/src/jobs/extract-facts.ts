// src/jobs/extract-facts.ts — LLM extracts atomic facts as derived memories
import type postgres from "postgres";
import { generate, embed, vec } from "../ollama.ts";
import { env } from "../db.ts";

const SYSTEM = `You are a fact extractor. From the text, return ONLY a JSON object:
{"facts": [{"content": "self-contained atomic fact in one sentence", "category": "short category", "importance": 0.0-1.0}]}
Rules:
- Each fact must be self-contained (understandable without the document).
- Include concrete subjects, dates, amounts and identifiers.
- Do not invent. If there are no relevant facts, return {"facts": []}.
- At most 30 facts per call.`;

interface Fact {
  content: string;
  category?: string;
  importance?: number;
}

export async function extractFacts(tx: postgres.TransactionSql, payload: { document_id: string }) {
  if (!payload.document_id) return;
  const docs = await tx<
    Array<{
      tenant_id: string;
      workspace_id: string;
      uploaded_by: string;
      scope: string;
      agent_id: string;
      metadata: Record<string, unknown> | null;
    }>
  >`
    SELECT tenant_id, workspace_id, uploaded_by, scope::text,
           COALESCE(agent_id, 'main') AS agent_id,
           COALESCE(metadata, '{}'::jsonb) AS metadata
    FROM documents WHERE id = ${payload.document_id}
  `;
  if (docs.length === 0) return;
  const doc = docs[0];
  const meta = doc.metadata ?? {};
  const who = typeof meta.who === "string" && meta.who.trim() ? meta.who.trim() : null;
  const validFrom = typeof meta.valid_from === "string" && meta.valid_from ? meta.valid_from : null;
  const sourceType = typeof meta.source_type === "string" && meta.source_type ? meta.source_type : "document";
  const sourceId = typeof meta.source_id === "string" && meta.source_id ? meta.source_id : payload.document_id;
  const projectId = typeof meta.project_id === "string" && meta.project_id ? meta.project_id : null;

  const chunks = await tx<Array<{ id: string; content: string; chunk_index: number }>>`
    SELECT id::text, content, chunk_index FROM document_chunks
    WHERE document_id = ${payload.document_id} AND chunk_index >= 0
    ORDER BY chunk_index
    LIMIT 50
  `;

  let totalFacts = 0;
  for (const ch of chunks) {
    let facts: Fact[] = [];
    try {
      const raw = await generate(env.extractorModel, ch.content.slice(0, 8000), {
        format: "json",
        system: SYSTEM,
      });
      const parsed = JSON.parse(raw) as { facts?: Fact[] };
      facts = (parsed.facts ?? []).filter((f) => f && typeof f.content === "string");
    } catch (e) {
      console.warn(`[extract-facts] chunk ${ch.chunk_index} failed: ${(e as Error).message}`);
      continue;
    }

    for (const f of facts) {
      const v = await embed(f.content).catch(() => null);
      const inserted = await tx<Array<{ id: string; created: boolean }>>`
        WITH ins AS (
          INSERT INTO memories (
            tenant_id, workspace_id, agent_id, scope, type, category, content,
            origin, source_id, source_type, who, why,
            confidence, importance, embedding_model, extractor_model, updated_by,
            project_id, valid_from, observed_at, memory_class
          ) VALUES (
            ${doc.tenant_id}, ${doc.workspace_id}, ${doc.agent_id}, ${doc.scope}::memory_scope,
            'fact', ${f.category ?? null}, ${f.content},
            'extractor', ${sourceId}, ${sourceType}, ${who}, 'extracted from document chunk',
            0.7, ${f.importance ?? 0.5},
            ${v ? env.embedModel : null}, ${env.extractorModel}, 'system',
            ${projectId}, ${validFrom}::timestamptz, now(), 'fact'
          )
          ON CONFLICT (workspace_id, dedup_owner, content_hash) DO UPDATE SET access_count = memories.access_count
          RETURNING id, (xmax = 0) AS created
        )
        SELECT id::text, created FROM ins
      `;
      const row = inserted[0];
      if (v && row?.created) {
        await tx`
          INSERT INTO memory_embeddings (memory_id, model, dim, embedding)
          VALUES (${row.id}, ${env.embedModel}, ${env.embedDim}, ${vec(v)}::vector)
          ON CONFLICT (memory_id) DO NOTHING
        `;
      }
      if (row && !row.created && who) {
        await tx`
          UPDATE memories
          SET who = COALESCE(who, ${who}),
              valid_from = COALESCE(valid_from, ${validFrom}::timestamptz),
              source_type = COALESCE(NULLIF(source_type, 'document'), ${sourceType}),
              source_id = COALESCE(source_id, ${sourceId})
          WHERE id = ${row.id}
        `;
      }
      await tx`
        INSERT INTO document_facts (document_id, memory_id, chunk_id, is_derived)
        VALUES (${payload.document_id}, ${row.id}, ${ch.id}, true)
      `;
      totalFacts++;
    }
  }

  await tx`UPDATE documents SET status = 'ready' WHERE id = ${payload.document_id}`;
  await tx`
    INSERT INTO ingestion_jobs (kind, payload)
    VALUES ('auto_link', ${JSON.stringify({ document_id: payload.document_id })}::jsonb)
  `;
  console.log(`[extract-facts] ${payload.document_id}: ${totalFacts} facts who=${who ?? "-"}`);
}
