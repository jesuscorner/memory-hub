import { memoryClassification } from '../classification-schema.ts';
// src/jobs/classify-memory.ts — classifies a memory with an LLM and assigns memory_class + type + category.
import type postgres from "postgres";
import { generate, OllamaUnavailableError } from "../ollama.ts";
import { env } from "../db.ts";

const SYSTEM = `You are a memory classifier. You receive ONE short text representing a memory and return ONLY a JSON object with the keys:
- "memory_class": EXACTLY one of ["fact","preference","episodic","procedural","semantic","instruction","note"].
  · fact         = objective fact, verifiable data.
  · preference   = a preference or taste of the user.
  · episodic     = a concrete event in time ("yesterday we did X").
  · procedural   = an operational step/instruction, how to do something.
  · semantic     = general knowledge not tied to an event.
  · instruction  = a directive for the agent ("always answer in Spanish").
  · note         = does not fit any of the above.
- "type": short free-form label, e.g. "language-preference", "deploy-rule" (kebab-case, max 32 chars).
- "category": optional grouping ("user","system","project",...). May be null.
Do not include explanations. JSON only.`;

const ALLOWED_CLASSES = new Set([
  "fact",
  "preference",
  "episodic",
  "procedural",
  "semantic",
  "instruction",
  "note",
]);

export async function classifyMemory(
  tx: postgres.TransactionSql,
  payload: { memory_id: string },
) {
  const rows = await tx<Array<{ content: string }>>`
    SELECT content FROM memories WHERE id = ${payload.memory_id}
  `;
  if (rows.length === 0) return; // memory deleted before processing
  const content = rows[0].content.slice(0, 4000);

  let parsed: { memory_class?: string; type?: string | null; category?: string | null } = {};
  try {
    const raw = await generate(env.classifierModel, content, {
      format: "json",
      system: SYSTEM,
      temperature: 0.1,
    });
    parsed = memoryClassification(JSON.parse(raw));
  } catch (e) {
    if (e instanceof OllamaUnavailableError) throw e; // retryable
    console.warn(`[classify-memory] LLM parse failed: ${(e as Error).message}`);
    return;
  }

  const cls =
    parsed.memory_class && ALLOWED_CLASSES.has(parsed.memory_class)
      ? parsed.memory_class
      : "note";
  const type = typeof parsed.type === "string" ? parsed.type.slice(0, 32) : null;
  const cat = typeof parsed.category === "string" ? parsed.category.slice(0, 64) : null;

  await tx`
    UPDATE memories
    SET memory_class = ${cls}::memory_class,
        type     = COALESCE(${type}, type),
        category = COALESCE(${cat}, category),
        updated_at = now()
    WHERE id = ${payload.memory_id}
  `;
}
