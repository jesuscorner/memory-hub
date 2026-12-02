// src/rerank.ts — reranker via OpenAI-compatible chat completions.
import { fetchAI } from "./openai-fallback.ts";
//
// If RERANK_MODEL is configured, /search?rerank=true reorders the top-N
// candidates by scoring (query, passage) pairs with the configured backend.
//
//   "openai":  uses OpenAI Chat Completions with RERANK_MODEL (e.g. gpt-4o-mini)
//
// Modes (RERANK_MODE):
//   "batch"  (default): a single call with all passages; the model returns
//                       {scores:[{id,score}]}. Automatic fallback to single.
//   "single":           one call per passage.
import { config } from "./config.ts";
import { rerankRequests, rerankDuration } from "./metrics.ts";

const PROMPT_SINGLE = `You are a reranker. You receive ONE query and ONE passage. Return ONLY a JSON {"score": 0.0-1.0} indicating relevance.`;
const PROMPT_BATCH = `You are a reranker. You receive a query and several passages with ids. Return ONLY a JSON {"scores":[{"id":"...","score":0.0-1.0}, ...]} with one object per passage, omitting none and with no extra text.`;


// ─── OpenAI reranking ──────────────────────────────────────────────────────

async function openaiScoreOne(query: string, content: string): Promise<number | null> {
  if (!config.rerankModel || !config.openaiApiKey) return null;
  try {
    const res = await fetchAI(`${config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": `Bearer ${config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: config.rerankModel,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PROMPT_SINGLE },
          { role: "user", content: `query: ${query}\n---\npassage: ${content.slice(0, 1500)}` },
        ],
        max_tokens: 32,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = j.choices?.[0]?.message?.content;
    if (!text) return null;
    const parsed = JSON.parse(text) as { score?: number };
    if (typeof parsed.score !== "number") return null;
    return Math.max(0, Math.min(1, parsed.score));
  } catch {
    return null;
  }
}

async function openaiScoreBatch(
  query: string,
  items: Array<{ id: string; content: string }>,
): Promise<Map<string, number> | null> {
  if (!config.rerankModel || !config.openaiApiKey || items.length === 0) return null;
  const passages = items.map((it) => ({ id: it.id, text: it.content.slice(0, 1200) }));
  try {
    const res = await fetchAI(`${config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": `Bearer ${config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: config.rerankModel,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PROMPT_BATCH },
          { role: "user", content: `query: ${query}\n---\npassages: ${JSON.stringify(passages)}` },
        ],
        max_tokens: 256,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = j.choices?.[0]?.message?.content;
    if (!text) return null;
    const parsed = JSON.parse(text) as { scores?: Array<{ id: string; score: number }> };
    if (!Array.isArray(parsed.scores) || parsed.scores.length === 0) return null;
    const m = new Map<string, number>();
    for (const s of parsed.scores) {
      if (typeof s.id !== "string" || typeof s.score !== "number") continue;
      m.set(s.id, Math.max(0, Math.min(1, s.score)));
    }
    if (m.size === 0) return null;
    return m;
  } catch {
    return null;
  }
}

export async function rerank<T extends { id: string; content: string }>(
  query: string,
  items: T[],
  limit: number,
): Promise<T[]> {
  if (!config.rerankModel || items.length === 0) return items.slice(0, limit);
  const top = items.slice(0, Math.min(items.length, config.rerankTopN));
  const t0 = performance.now();

  const batchFn = openaiScoreBatch;
  const singleFn = openaiScoreOne;

  if (config.rerankMode === "batch") {
    const scores = await batchFn(query, top);
    if (scores && scores.size >= Math.ceil(top.length / 2)) {
      const out = top
        .map((it, index) => ({ it, index, s: scores.get(it.id) ?? -1 }))
        .sort((a, b) => (b.s - a.s) || (a.index - b.index))
        .slice(0, limit)
        .map((x) => x.it);
      rerankRequests.inc({ mode: "batch", result: "ok" });
      rerankDuration.observe({ mode: "batch" }, (performance.now() - t0) / 1000);
      return out;
    }
    rerankRequests.inc({ mode: "batch", result: "fallback" });
  }

  const scored = await Promise.all(
    top.map(async (it) => ({ it, s: (await singleFn(query, it.content)) ?? -1 })),
  );
  const ok = scored.filter((x) => x.s >= 0);
  rerankDuration.observe({ mode: "single" }, (performance.now() - t0) / 1000);
  if (ok.length === 0) {
    rerankRequests.inc({ mode: "single", result: "fail" });
    return items.slice(0, limit);
  }
  rerankRequests.inc({ mode: "single", result: "ok" });
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.it);
}
