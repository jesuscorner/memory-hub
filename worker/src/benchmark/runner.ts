// src/benchmark/runner.ts — Memory Hub benchmark with baselines
import { sql } from "../db.ts";
import { generate, embed, vec } from "../ollama.ts";
import { env } from "../db.ts";

type Baseline = "no_memory" | "vector_only" | "bm25_only" | "hybrid_search" | "proactive_v1" | "oracle";
type RunOptions = { dataset?: string; model?: string; limit?: number; questions?: string[]; maxTokens?: number };

const WORKSPACE = "default-ws";

// Generic English function words; the benchmark does no query expansion, so
// scores reflect the retrieval pipeline itself.
const STOP_WORDS = new Set([
  "about", "above", "after", "again", "also", "been", "before", "being", "below",
  "between", "both", "could", "does", "doing", "down", "during", "each", "even",
  "every", "from", "further", "have", "having", "here", "into", "just", "like",
  "many", "more", "most", "much", "must", "only", "other", "over", "same", "should",
  "some", "such", "than", "that", "their", "theirs", "them", "then", "there",
  "these", "they", "this", "those", "through", "under", "until", "very", "were",
  "what", "when", "where", "which", "while", "will", "with", "would", "your",
  "yours", "still", "today",
]);

function keywordTerms(question: string): string[] {
  const terms = question
    .split(/\W+/)
    .filter((t: string) => t.length > 3 && !STOP_WORDS.has(t.toLowerCase()));
  return [...new Set(terms)].slice(0, 14);
}

async function retrieveContext(question: string, baseline: Baseline): Promise<{ context: string; tokens: number }> {
  if (baseline === "no_memory") {
    return { context: "No memory context available.", tokens: 5 };
  }
  if (baseline === "oracle") {
    const q = await sql`SELECT id::text FROM memories WHERE status = 'active' LIMIT 5`;
    const ids = q.map((r: any) => r.id);
    const memories = await sql`SELECT content FROM memories WHERE id = ANY(${ids}::uuid[]) AND status = 'active'`;
    const ctx = memories.map((m: any) => `- ${m.content}`).join("\n");
    return { context: ctx, tokens: Math.ceil(ctx.length / 4) };
  }

  const parts: string[] = [];

  if (baseline === "bm25_only" || baseline === "hybrid_search" || baseline === "proactive_v1") {
    const terms = keywordTerms(question);
    if (terms.length > 0) {
      const seen = new Set<string>();
      const bm25Results: Array<{ id: string; content: string }> = [];
      for (const term of terms) {
        const rows = await sql<Array<{ id: string; content: string }>>`
          SELECT id::text, content FROM memories
          WHERE workspace_id = ${WORKSPACE} AND status = 'active' AND content ILIKE ${`%${term}%`}
          ORDER BY created_at DESC LIMIT 3
        `;
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          bm25Results.push(row);
          if (bm25Results.length >= 8) break;
        }
        if (bm25Results.length >= 8) break;
      }
      if (bm25Results.length > 0) {
        parts.push("## Relevant memories (keyword):\n" + bm25Results.map((r: any) => `- ${r.content}`).join("\n"));
      }
    }
  }

  if (baseline === "vector_only" || baseline === "hybrid_search" || baseline === "proactive_v1") {
    const queryEmbed = await embed(question);
    const v = vec(queryEmbed);
    const vectorResults = await sql`
      SELECT m.content, (e.embedding <=> ${v}::vector) AS dist
      FROM memory_embeddings e
      JOIN memories m ON m.id = e.memory_id
      WHERE m.workspace_id = ${WORKSPACE} AND m.status = 'active'
      ORDER BY e.embedding <=> ${v}::vector
      LIMIT 5
    `;
    if (vectorResults.length > 0) {
      parts.push("## Relevant memories (vector):\n" + vectorResults.map((r: any) => `- ${r.content}`).join("\n"));
    }
  }

  if (baseline === "proactive_v1") {
    const summaries = await sql`
      SELECT summary_text FROM memory_summaries
      WHERE workspace_id = ${WORKSPACE}
      ORDER BY importance DESC, period_start DESC LIMIT 5
    `;
    if (summaries.length > 0) {
      parts.push("## Summaries:\n" + summaries.map((s: any) => `- ${s.summary_text}`).join("\n"));
    }
    const entities = await sql`
      SELECT canonical_name, entity_type, mention_count FROM entities
      WHERE workspace_id = ${WORKSPACE}
      ORDER BY mention_count DESC LIMIT 15
    `;
    if (entities.length > 0) {
      parts.push("## Known entities:\n" + entities.map((e: any) => `- ${e.canonical_name} (${e.entity_type}, ${e.mention_count} mentions)`).join("\n"));
    }
  }

  const context = parts.join("\n\n") || "No relevant context found.";
  return { context, tokens: Math.ceil(context.length / 4) };
}

async function evaluateResponse(
  response: string,
  q: any,
): Promise<{ correct: boolean; hallucinated: boolean; abstained: boolean; matched: string[] }> {
  const lower = response.toLowerCase();
  const keywords: string[] = q.expected_keywords || [];
  const forbidden: string[] = q.forbidden_hallucinations || [];
  const matched = keywords.filter((k: string) =>
    k.split("|").some((alias) => alias.trim() && lower.includes(alias.trim().toLowerCase())),
  );
  const abstained = lower.includes("i don't") || lower.includes("not sure") || lower.includes("no information") || lower.includes("i cannot") || lower.includes("i can't");
  const hallucinated = forbidden.some((h: string) => lower.includes(h.toLowerCase()));
  const correct = keywords.length === 0
    ? !hallucinated
    : matched.length >= Math.ceil(keywords.length * 0.5);
  return { correct, hallucinated, abstained, matched };
}

export async function runBenchmark(baseline: Baseline, split: string = "test", opts: RunOptions = {}): Promise<void> {
  const model = opts.model ?? env.llmModel;
  const envMaxTokens = parseInt(process.env.BENCHMARK_MAX_TOKENS ?? "512", 10);
  const maxTokens = opts.maxTokens ?? (Number.isFinite(envMaxTokens) && envMaxTokens > 0 ? envMaxTokens : 512);
  const datasetName = opts.dataset ?? process.env.BENCHMARK_DATASET ?? "memhub_local_v1";
  console.log(`[benchmark] Starting dataset=${datasetName} baseline=${baseline} split=${split} model=${model} max_tokens=${maxTokens}`);

  const dataset = await sql`SELECT id::text, name FROM benchmark_datasets WHERE name = ${datasetName} LIMIT 1`;
  if (dataset.length === 0) { console.error(`[benchmark] Dataset not found: ${datasetName}`); return; }
  const datasetId = dataset[0].id;

  let questions: Record<string, any>[] = await sql`
    SELECT question_id, question, should_recall, expected_keywords, expected_facts,
           forbidden_hallucinations, source_memory_ids, difficulty, split
    FROM benchmark_questions
    WHERE dataset_id = ${datasetId}::uuid AND split = ${split}
    ORDER BY question_id
  `;

  if (opts.questions && opts.questions.length > 0) {
    const wanted = new Set(opts.questions);
    questions = questions.filter((q: any) => wanted.has(q.question_id));
  }
  if (opts.limit && opts.limit > 0) questions = questions.slice(0, opts.limit);

  if (questions.length === 0) { console.error(`[benchmark] No questions for split=${split}`); return; }

  const [run] = await sql<Array<{ id: string }>>`
    INSERT INTO benchmark_runs (dataset_id, baseline, workspace_id, started_at, metadata)
    VALUES (${datasetId}::uuid, ${baseline}, ${WORKSPACE}, now(), ${sql.json({ model, split, limit: opts.limit ?? null, questions: opts.questions ?? null, max_tokens: maxTokens })}::jsonb) RETURNING id::text
  `;

  const results: any[] = [];
  let totalTokens = 0;
  let totalLatency = 0;
  let correctCount = 0;
  let halluCount = 0;
  let abstCount = 0;

  for (const q of questions) {
    const t0 = performance.now();
    let context = "";
    let ctxTokens = 0;
    let response = "";
    let correct = false;
    let hallucinated = false;
    let abstained = false;
    let matched: string[] = [];

    try {
      const retrieved = await retrieveContext(q.question, baseline);
      context = retrieved.context;
      ctxTokens = retrieved.tokens;
      const answerPrompt = `Answer directly in <=80 words. Do not include reasoning. Use the supplied memory context when it is relevant. Include key names, places, actions, percentages, and numbers when known. If the memory context is empty or irrelevant, say the memory does not contain enough information.\n\nContext from user memory:\n${context}\n\nQuestion: ${q.question}`;
      response = await generate(model, answerPrompt, { temperature: 0.3, max_tokens: maxTokens });
      ({ correct, hallucinated, abstained, matched } = await evaluateResponse(response, q));
    } catch (e) {
      response = `[ERROR] ${(e as Error).message}`;
      abstained = true;
      console.warn(`[benchmark] ${q.question_id} (${q.difficulty}) errored: ${(e as Error).message}`);
    }

    const latency = performance.now() - t0;
    const tokens = ctxTokens + Math.ceil(response.length / 4);

    results.push({ question_id: q.question_id, correct, hallucinated, abstained, tokens_used: tokens, latency_ms: latency, context_used: context.slice(0, 500), response: response.slice(0, 500), matched_keywords: matched });
    if (correct) correctCount++;
    if (hallucinated) halluCount++;
    if (abstained) abstCount++;
    totalTokens += tokens;
    totalLatency += latency;

    console.log(`[benchmark] ${q.question_id} (${q.difficulty}): ${correct ? "✓" : abstained ? "∅" : hallucinated ? "⚠" : "✗"}`);
  }

  const n = results.length;
  await sql`
    UPDATE benchmark_runs SET finished_at = now(), total = ${n}, correct = ${correctCount},
      hallucinated = ${halluCount}, abstained = ${abstCount},
      accuracy = ${n > 0 ? correctCount / n : 0},
      avg_tokens = ${n > 0 ? Math.round(totalTokens / n) : 0},
      avg_latency_ms = ${n > 0 ? Math.round(totalLatency / n) : 0}
    WHERE id = ${run.id}::uuid
  `;

  for (const r of results) {
    const qRow = await sql`SELECT id::text FROM benchmark_questions WHERE dataset_id = ${datasetId}::uuid AND question_id = ${r.question_id} LIMIT 1`;
    if (qRow.length > 0) {
      await sql`
        INSERT INTO benchmark_results (run_id, question_id, correct, hallucinated, abstained, tokens_used, latency_ms, context_used, response, matched_keywords)
        VALUES (${run.id}::uuid, ${qRow[0].id}::uuid, ${r.correct}, ${r.hallucinated}, ${r.abstained}, ${r.tokens_used}, ${r.latency_ms}, ${r.context_used}, ${r.response}, ${r.matched_keywords}::text[])
      `;
    }
  }

  console.log(`\n[benchmark] Results for ${baseline}: Total: ${n} | Correct: ${correctCount} (${n > 0 ? Math.round(correctCount / n * 100) : 0}%) | Hall: ${halluCount} | Abstained: ${abstCount}`);
  console.log(`  Avg tokens: ${n > 0 ? Math.round(totalTokens / n) : 0} | Avg latency: ${n > 0 ? Math.round(totalLatency / n) : 0}ms | Run ID: ${run.id}`);
}

const args = process.argv.slice(2);
const baselineArg = args.find((a: string) => a.startsWith("--baseline="))?.split("=")[1] as Baseline | undefined;
const splitArg = args.find((a: string) => a.startsWith("--split="))?.split("=")[1] ?? "test";
const datasetArg = args.find((a: string) => a.startsWith("--dataset="))?.split("=")[1];
const modelArg = args.find((a: string) => a.startsWith("--model="))?.split("=")[1];
const limitArgRaw = args.find((a: string) => a.startsWith("--limit="))?.split("=")[1];
const limitArg = limitArgRaw ? parseInt(limitArgRaw, 10) : undefined;
const maxTokensArgRaw = args.find((a: string) => a.startsWith("--max-tokens="))?.split("=")[1];
const maxTokensArg = maxTokensArgRaw ? parseInt(maxTokensArgRaw, 10) : undefined;
const questionArgs = args
  .filter((a: string) => a.startsWith("--question="))
  .map((a: string) => a.split("=")[1])
  .filter(Boolean);
if (baselineArg) {
  runBenchmark(baselineArg, splitArg, { dataset: datasetArg, model: modelArg, limit: limitArg, questions: questionArgs, maxTokens: maxTokensArg }).then(() => process.exit(0)).catch((e: any) => { console.error(e); process.exit(1); });
} else {
  console.log("Usage: bun run src/benchmark/runner.ts --baseline=proactive_v1 --split=test [--dataset=memhub_local_v1] [--model=mimo-v2.5] [--limit=5] [--question=bm_011] [--max-tokens=512]");
}
