import { conflictVerdict } from '../classification-schema.ts';
// src/jobs/detect-conflict.ts — looks for semantic contradictions with active memories.
//
// Strategy:
//   1. Read the target memory + its embedding.
//   2. Take the top-3 active memories in the same workspace with sim >= SIM_MIN.
//   3. For each candidate, ask the LLM whether they contradict each other.
//   4. If contradicts && confidence >= CONF_MIN:
//        · INSERT memory_relations kind='contradicts'
//        · UPDATE memory.status='conflict_pending', conflict_with=candidate
//          (only if the memory is still 'active' and has no manual_override).
import type postgres from "postgres";
import { generate, OllamaUnavailableError } from "../ollama.ts";
import { workerConflicts } from "../metrics.ts";
import { env } from "../db.ts";

const SIM_MIN = 0.85;
const CONF_MIN = 0.7;
const TOP_K = 3;

const SYSTEM = `You are a contradiction judge. You receive two statements (A and B) and decide whether they CONTRADICT each other (not whether they differ, but whether one negates the other). Return ONLY JSON:
{"contradicts": true|false, "confidence": 0.0-1.0, "reason": "brief"}
Consider only a direct contradiction about the same subject/fact. If one is more specific than the other but compatible, they do NOT contradict.`;

export async function detectConflict(
  tx: postgres.Sql,
  payload: { memory_id: string },
) {
  const me = await tx<
    Array<{
      content: string;
      workspace_id: string;
      status: string;
      manual_override: boolean;
      dedup_owner: string;
      embedding: string;
    }>
  >`
    SELECT m.content, m.workspace_id, m.status::text, m.manual_override, m.dedup_owner,
           e.embedding::text AS embedding
    FROM memories m
    JOIN memory_embeddings e ON e.memory_id = m.id
    WHERE m.id = ${payload.memory_id}
  `;
  if (me.length === 0) return;
  const self = me[0];
  if (self.status !== "active") return; // already resolved or deleted
  if (self.manual_override) return; // pinned by the user; leave untouched

  const similar = await tx<Array<{ id: string; content: string; sim: number }>>`
    SELECT m.id::text, m.content,
           1 - (e.embedding <=> ${self.embedding}::vector) AS sim
    FROM memories m
    JOIN memory_embeddings e ON e.memory_id = m.id
    WHERE m.workspace_id = ${self.workspace_id}
      -- Only compare within one visibility group (sql/031): an agent's own
      -- private/shared memories, or the workspace/public ones. Otherwise a
      -- conflict mark would link a workspace memory to another agent's
      -- private memory and expose its id to every member.
      AND m.dedup_owner = ${self.dedup_owner}
      AND m.id <> ${payload.memory_id}
      AND m.status = 'active'
    ORDER BY e.embedding <=> ${self.embedding}::vector
    LIMIT ${TOP_K}
  `;

  let conflicts = 0;
  for (const cand of similar) {
    if (cand.sim < SIM_MIN) continue;
    let verdict: { contradicts?: boolean; confidence?: number; reason?: string } = {};
    try {
      const raw = await generate(
        env.classifierModel,
        `A: ${self.content.slice(0, 1200)}\nB: ${cand.content.slice(0, 1200)}`,
        { format: "json", system: SYSTEM, temperature: 0.1 },
      );
      verdict = conflictVerdict(JSON.parse(raw));
    } catch (e) {
      if (e instanceof OllamaUnavailableError) throw e;
      console.warn(`[detect-conflict] judge parse failed: ${(e as Error).message}`);
      continue;
    }
    if (!verdict.contradicts) continue;
    const conf = typeof verdict.confidence === "number" ? verdict.confidence : 0;
    if (conf < CONF_MIN) continue;

    await tx`
      INSERT INTO memory_relations (
        tenant_id, workspace_id, src_memory, dst_memory, kind, confidence, detected_by
      )
      SELECT m.tenant_id, m.workspace_id, ${payload.memory_id}::uuid, ${cand.id}::uuid,
             'contradicts'::relation_kind, ${conf}, 'auto'
      FROM memories m WHERE m.id = ${payload.memory_id}
      ON CONFLICT DO NOTHING
    `;

    // Mark the new memory as pending; keep the old one active so the
    // user decides via /resolve.
    if (conflicts === 0) {
      await tx`
        UPDATE memories
        SET status = 'conflict_pending'::memory_status,
            conflict_with = ${cand.id}::uuid,
            updated_at = now()
        WHERE id = ${payload.memory_id}
          AND status = 'active'
          AND manual_override = false
      `;
    }
    conflicts++;
    workerConflicts.inc();
  }
  if (conflicts > 0) {
    console.log(`[detect-conflict] memory=${payload.memory_id} conflicts=${conflicts}`);
  }
}
