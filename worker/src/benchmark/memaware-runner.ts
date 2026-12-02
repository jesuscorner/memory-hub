// src/benchmark/memaware-runner.ts — Internal benchmark inspired by MemAware
// Tests proactive memory surfacing: can the agent recall context the user
// didn't explicitly ask about?
//
// Usage: bun run src/benchmark/memaware-runner.ts
// Requires: OPENAI_API_KEY, OPENAI_BASE_URL, EMBED_OPENAI_* configured

import { sql } from "../db.ts";
import { generate, embed } from "../ollama.ts";
import { env } from "../db.ts";

interface BenchmarkQuestion {
  id: string;
  difficulty: "easy" | "medium" | "hard";
  question: string;
  should_recall: string;
  expected_keywords: string[];
}

interface BenchmarkResult {
  question_id: string;
  difficulty: string;
  correct: boolean;
  hallucinated: boolean;
  abstained: boolean;
  tokens_used: number;
  response: string;
}

// Sample questions derived from the user's actual memory corpus
// These should be expanded with real data from the conversations table
async function generateQuestions(): Promise<BenchmarkQuestion[]> {
  const memories = await sql<
    Array<{ id: string; content: string; workspace_id: string; agent_id: string }>
  >`
    SELECT id::text, content, workspace_id, agent_id
    FROM memories
    WHERE status = 'active' AND truth_status != 'rejected'
    ORDER BY created_at DESC
    LIMIT 50
  `;

  if (memories.length < 5) {
    console.log("[benchmark] Not enough memories to generate questions. Need at least 5.");
    return [];
  }

  const memoryContext = memories
    .slice(0, 20)
    .map((m, i) => `M${i}: ${m.content}`)
    .join("\n");

  const prompt = `Given these memories from a user's history, generate 5 implicit context questions.
Each question should reference past context WITHOUT explicitly mentioning it.
For each question, provide the expected recall and 2-3 keywords that should appear in a correct response.

Memories:
${memoryContext}

Return JSON array:
[
  {
    "id": "bm_<n>",
    "difficulty": "easy|medium|hard",
    "question": "A natural user request that requires recalling past context",
    "should_recall": "The memory content that should be surfaced",
    "expected_keywords": ["keyword1", "keyword2"]
  }
]
Easy = keyword overlap exists. Medium = same domain, different words. Hard = cross-domain.`;

  const raw = await generate(env.extractorModel, prompt, {
    format: "json",
    system: "You are a benchmark question generator. Return valid JSON only.",
    temperature: 0.3,
  });

  try {
    return JSON.parse(raw);
  } catch {
    console.error("[benchmark] Failed to parse generated questions");
    return [];
  }
}

async function runProactiveRetrieval(
  question: string,
  workspaceId: string,
): Promise<{ context: string; tokens: number }> {
  // 1. Semantic search via summaries (proactive layer)
  const summaries = await sql<
    Array<{ summary_text: string; key_facts: unknown; importance: number }>
  >`
    SELECT summary_text, key_facts, importance
    FROM memory_summaries
    WHERE workspace_id = ${workspaceId}
    ORDER BY importance DESC, period_start DESC
    LIMIT 5
  `;

  // 2. Entity graph (what entities are relevant?)
  const entities = await sql<
    Array<{ canonical_name: string; entity_type: string; mention_count: number }>
  >`
    SELECT canonical_name, entity_type, mention_count
    FROM entities
    WHERE workspace_id = ${workspaceId}
    ORDER BY mention_count DESC
    LIMIT 15
  `;

  // 3. Vector search on memories
  const queryEmbed = await embed(question);
  const vectorResults = await sql<
    Array<{ content: string; confidence: number }>
  >`
    SELECT m.content, (e.embedding <=> ${queryEmbed}::vector) AS confidence
    FROM memory_embeddings e
    JOIN memories m ON m.id = e.memory_id
    WHERE m.workspace_id = ${workspaceId} AND m.status = 'active'
    ORDER BY e.embedding <=> ${queryEmbed}::vector
    LIMIT 5
  `;

  const contextParts: string[] = [];
  if (summaries.length > 0) {
    contextParts.push(
      "## Recent summaries:\n" +
        summaries.map((s) => `- ${s.summary_text}`).join("\n"),
    );
  }
  if (entities.length > 0) {
    contextParts.push(
      "## Known entities:\n" +
        entities.map((e) => `- ${e.canonical_name} (${e.entity_type}, ${e.mention_count} mentions)`).join("\n"),
    );
  }
  if (vectorResults.length > 0) {
    contextParts.push(
      "## Relevant memories:\n" +
        vectorResults.map((r) => `- ${r.content}`).join("\n"),
    );
  }

  const context = contextParts.join("\n\n");
  return { context, tokens: Math.ceil(context.length / 4) };
}

async function evaluateResponse(
  response: string,
  expectedKeywords: string[],
): Promise<{ correct: boolean; hallucinated: boolean; abstained: boolean }> {
  const lowerResp = response.toLowerCase();
  const matched = expectedKeywords.filter((k) => lowerResp.includes(k.toLowerCase()));

  const correct = matched.length >= Math.ceil(expectedKeywords.length * 0.5);
  const abstained = response.length < 50 || lowerResp.includes("i don't") || lowerResp.includes("i am not sure");
  // Simple hallucination check: if response references entities not in context
  const hallucinated = false; // Would need LLM judge for proper detection

  return { correct, hallucinated, abstained };
}

export async function runBenchmark(): Promise<{
  total: number;
  correct: number;
  hallucinated: number;
  abstained: number;
  accuracy: number;
  avg_tokens: number;
  results: BenchmarkResult[];
}> {
  console.log("[benchmark] Generating questions...");
  const questions = await generateQuestions();

  if (questions.length === 0) {
    return { total: 0, correct: 0, hallucinated: 0, abstained: 0, accuracy: 0, avg_tokens: 0, results: [] };
  }

  const results: BenchmarkResult[] = [];

  for (const q of questions) {
    const ws = "default-ws";

    const { context, tokens } = await runProactiveRetrieval(q.question, ws);

    const answerPrompt = `You are an AI assistant with access to the user's memory context.
Answer the user's question. If the context contains relevant information, use it.
If not, give your best answer.

Context:
${context}

User question: ${q.question}`;

    const response = await generate(env.llmModel, answerPrompt, {
      temperature: 0.3,
    });

    const { correct, hallucinated, abstained } = await evaluateResponse(response, q.expected_keywords);

    results.push({
      question_id: q.id,
      difficulty: q.difficulty,
      correct,
      hallucinated,
      abstained,
      tokens_used: tokens + Math.ceil(response.length / 4),
      response: response.slice(0, 200),
    });

    console.log(`[benchmark] ${q.id} (${q.difficulty}): ${correct ? "✓" : abstained ? "∅" : "✗"}`);
  }

  const correctCount = results.filter((r) => r.correct).length;
  const halluCount = results.filter((r) => r.hallucinated).length;
  const abstCount = results.filter((r) => r.abstained).length;
  const totalTokens = results.reduce((sum, r) => sum + r.tokens_used, 0);

  return {
    total: results.length,
    correct: correctCount,
    hallucinated: halluCount,
    abstained: abstCount,
    accuracy: results.length > 0 ? correctCount / results.length : 0,
    avg_tokens: results.length > 0 ? Math.round(totalTokens / results.length) : 0,
    results,
  };
}
