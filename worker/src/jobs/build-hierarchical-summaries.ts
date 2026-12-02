// src/jobs/build-hierarchical-summaries.ts
// Builds daily/weekly/topic summaries from memories and episodes.
// Creates proactive overview layers so the agent can surface context
// even when the user's query has no keyword overlap (MemAware-style).
import { sql, env } from "../db.ts";
import { generate, embedBatch } from "../ollama.ts";

const SUMMARY_SYSTEM = `You are a memory summarization system. Given a set of memories from a time period, create a concise summary.
Return JSON:
{
  "summary": "2-4 sentence overview of what happened in this period",
  "key_facts": ["important fact 1", "important fact 2"],
  "importance": 0.5
}
Focus on: decisions made, preferences expressed, problems solved, and recurring topics.`;

interface SummaryResult {
  summary: string;
  key_facts: string[];
  importance: number;
}

function safeParseSummary(raw: string): SummaryResult | null {
  try {
    const parsed = JSON.parse(raw);
    const summary = typeof parsed.summary === "string" ? parsed.summary : "";
    if (!summary || summary.length < 10) return null;
    const keyFacts = Array.isArray(parsed.key_facts)
      ? parsed.key_facts.filter((f: unknown) => typeof f === "string" && f.length > 0)
      : [];
    const importance = typeof parsed.importance === "number"
      ? Math.max(0, Math.min(1, parsed.importance))
      : 0.5;
    return { summary, key_facts: keyFacts, importance };
  } catch {
    return null;
  }
}

export async function buildDailySummaries(): Promise<{ created: number; skipped: number }> {
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);

  const workspaces = await sql`
    SELECT DISTINCT m.workspace_id, m.tenant_id, m.agent_id
    FROM memories m
    WHERE m.status = 'active'
      AND m.created_at >= ${yesterday.toISOString()}::timestamptz
      AND m.created_at < ${today.toISOString()}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM memory_summaries s
        WHERE s.workspace_id = m.workspace_id
          AND s.summary_level = 'daily'
          AND s.period_start = ${yesterday.toISOString()}::timestamptz
          AND (s.agent_id = m.agent_id OR (s.agent_id IS NULL AND m.agent_id IS NOT NULL))
      )
  `;

  let created = 0;
  let skipped = 0;

  for (const ws of workspaces) {
    const memories = await sql`
      SELECT id::text, content, memory_class::text, created_at::text
      FROM memories
      WHERE workspace_id = ${ws.workspace_id}
        AND agent_id = ${ws.agent_id}
        AND status = 'active'
        AND created_at >= ${yesterday.toISOString()}::timestamptz
        AND created_at < ${today.toISOString()}::timestamptz
      ORDER BY created_at
      LIMIT 100
    `;

    if (memories.length < 3) { skipped++; continue; }

    const memoryText = memories.map((m) => `[${m.memory_class}] ${m.content}`).join("\n");

    try {
      const raw = await generate(env.extractorModel, memoryText, {
        format: "json", system: SUMMARY_SYSTEM, temperature: 0.2,
      });
      const result = safeParseSummary(raw);
      if (!result) { skipped++; continue; }

      const summaryIds = memories.map((m) => m.id);
      const [inserted] = await sql<Array<{ id: string }>>`
        INSERT INTO memory_summaries (tenant_id, workspace_id, agent_id, summary_level, period_start, period_end, summary_text, key_facts, source_memory_ids, importance)
        VALUES (
          ${ws.tenant_id}, ${ws.workspace_id}, ${ws.agent_id},
          'daily',
          ${yesterday.toISOString()}::timestamptz,
          ${today.toISOString()}::timestamptz,
          ${result.summary},
          ${JSON.stringify(result.key_facts)}::jsonb,
          ${summaryIds}::uuid[],
          ${result.importance}
        )
        RETURNING id::text
      `;

      try {
        const [embedding] = await embedBatch([result.summary]);
        await sql`
          INSERT INTO memory_summary_embeddings (summary_id, embedding, model)
          VALUES (${inserted.id}::uuid, ${`[${embedding.join(",")}]`}::vector, ${env.embedModel})
          ON CONFLICT (summary_id) DO NOTHING
        `;
      } catch { /* non-fatal */ }

      created++;
    } catch (e) {
      console.error(`[summaries] workspace ${ws.workspace_id}: ${(e as Error).message}`);
      skipped++;
    }
  }

  return { created, skipped };
}

export async function buildTopicSummaries(): Promise<{ created: number; skipped: number }> {
  // Existing topic summaries are never rebuilt (NOT EXISTS below), so first
  // remove the ones the scope rule would not produce: built from private or
  // shared memories, or from memories deleted since (sql/034). Topics that
  // still have enough eligible sources are summarised again below.
  const reconciled = await sql`SELECT * FROM derived_data_reconcile()`;
  console.log(`[topic-summaries] reconcile ${JSON.stringify(reconciled)}`);

  const topics = await sql`
    SELECT e.id::text, e.canonical_name, e.workspace_id, e.tenant_id
    FROM entities e
    WHERE e.mention_count >= 3
      AND NOT EXISTS (
        SELECT 1 FROM memory_summaries s
        WHERE s.workspace_id = e.workspace_id AND s.topic = e.canonical_name
          AND s.summary_level = 'topic'
      )
    LIMIT 20
  `;

  let created = 0;
  let skipped = 0;

  for (const topic of topics) {
    const memories = await sql`
      SELECT m.id::text, m.content
      FROM entity_mentions em
      JOIN memories m ON m.id = em.source_id::uuid AND em.source_type = 'memory'
      WHERE em.entity_id = ${topic.id}::uuid
        AND m.status = 'active'
        -- Topic summaries have agent_id NULL (workspace-visible).
        AND m.scope IN ('workspace','public')
      ORDER BY m.created_at DESC
      LIMIT 50
    `;

    if (memories.length < 2) { skipped++; continue; }

    const memoryText = memories.map((m) => m.content).join("\n");

    try {
      const raw = await generate(env.extractorModel, `Topic: ${topic.canonical_name}\n\nMemories:\n${memoryText}`, {
        format: "json", system: SUMMARY_SYSTEM, temperature: 0.2,
      });
      const result = safeParseSummary(raw);
      if (!result) { skipped++; continue; }

      const summaryIds = memories.map((m) => m.id);
      const [inserted] = await sql<Array<{ id: string }>>`
        INSERT INTO memory_summaries (tenant_id, workspace_id, summary_level, topic, period_start, period_end, summary_text, key_facts, source_memory_ids, importance)
        VALUES (
          ${topic.tenant_id}, ${topic.workspace_id},
          'topic', ${topic.canonical_name},
          now() - interval '30 days', now(),
          ${result.summary},
          ${JSON.stringify(result.key_facts)}::jsonb,
          ${summaryIds}::uuid[],
          ${result.importance}
        )
        RETURNING id::text
      `;

      try {
        const [embedding] = await embedBatch([result.summary]);
        await sql`
          INSERT INTO memory_summary_embeddings (summary_id, embedding, model)
          VALUES (${inserted.id}::uuid, ${`[${embedding.join(",")}]`}::vector, ${env.embedModel})
          ON CONFLICT (summary_id) DO NOTHING
        `;
      } catch { /* non-fatal */ }

      created++;
    } catch (e) {
      console.error(`[topic-summaries] ${topic.canonical_name}: ${(e as Error).message}`);
      skipped++;
    }
  }

  return { created, skipped };
}
