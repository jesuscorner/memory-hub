// src/embed.ts — OpenAI-compatible embeddings client (OpenRouter, etc.)
import { config } from "./config.ts";
import { embedRequests, embedDuration, embedTokens } from "./metrics.ts";

/**
 * Batch embeddings. Returns null if the backend is unavailable or fails,
 * so search degrades to FTS-only without breaking the request.
 */
export async function embedBatch(texts: string[]): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  const backend = config.embedBackend;
  const t0 = performance.now();
  const result = await embedBatchInner(texts);
  embedDuration.observe({ backend }, (performance.now() - t0) / 1000);
  embedRequests.inc({ backend, result: result ? "ok" : "fail" }, texts.length);
  return result?.vectors ?? null;
}

async function embedBatchInner(texts: string[]): Promise<{ vectors: number[][]; tokens?: number } | null> {
  try {
    const apiKey = config.embedApiKey || config.openaiApiKey;
    if (!apiKey) {
      console.warn("[embed] EMBED_OPENAI_API_KEY/OPENAI_API_KEY not set");
      return null;
    }
    const base = (config.embedOpenaiBaseUrl || config.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const r = await fetch(`${base}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": `Bearer ${apiKey}`,
        "X-Title": "Memory Hub",
      },
      body: JSON.stringify({ model: config.embedModel, input: texts }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) {
      console.warn(`[embed] openai returned ${r.status}: ${await r.text().catch(() => "")}`);
      return null;
    }
    const j = (await r.json()) as { data?: Array<{ embedding: number[]; index: number }>; usage?: { prompt_tokens?: number; total_tokens?: number } };
    if (!j.data || j.data.length !== texts.length) {
      console.warn(`[embed] openai: expected ${texts.length} vectors, got ${j.data?.length}`);
      return null;
    }
    const vectors = j.data.slice().sort((a, b) => a.index - b.index).map((d) => d.embedding);
    const tokens = j.usage?.total_tokens ?? j.usage?.prompt_tokens;
    for (const v of vectors) {
      if (v.length !== config.embedDim) {
        console.warn(`[embed] unexpected dim: got ${v.length}, expected ${config.embedDim}`);
        return null;
      }
    }
    if (tokens && tokens > 0) {
      embedTokens.inc({ backend: config.embedBackend, model: config.embedModel }, tokens);
    }
    return { vectors, tokens };
  } catch (e) {
    console.warn(`[embed] failed: ${(e as Error).message}`);
    return null;
  }
}

export async function embed(text: string): Promise<number[] | null> {
  const vs = await embedBatch([text]);
  return vs ? vs[0] : null;
}

export function vectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
