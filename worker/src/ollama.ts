import { fetchAI } from "./openai-fallback.ts";
// src/ollama.ts — OpenAI-compatible client (historical module name).
import { env } from "./db.ts";
import {
  workerEmbedRequests,
  workerEmbedDuration,
  workerEmbedTokens,
  workerGenerateRequests,
  workerGenerateDuration,
} from "./metrics.ts";

export class OllamaUnavailableError extends Error {}

/** Embeddings via OpenAI-compatible API (/v1/embeddings). */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const backend = env.embedBackend;
  const t0 = performance.now();
  try {
    const vectors = await embedBatchInner(texts);
    workerEmbedRequests.inc({ backend, result: "ok" }, texts.length);
    return vectors;
  } catch (e) {
    workerEmbedRequests.inc({ backend, result: "fail" }, texts.length);
    throw e;
  } finally {
    workerEmbedDuration.observe({ backend }, (performance.now() - t0) / 1000);
  }
}

async function embedBatchInner(texts: string[]): Promise<number[][]> {
  const apiKey = env.embedOpenaiApiKey || env.openaiApiKey;
  if (!apiKey) throw new Error("EMBED_OPENAI_API_KEY/OPENAI_API_KEY not set");
  const baseUrl = (env.embedOpenaiBaseUrl || env.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  const r = await fetch(`${baseUrl}/embeddings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${apiKey}`,
      "X-Title": "Memory Hub",
    },
    body: JSON.stringify({ model: env.embedModel, input: texts }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) {
    throw new OllamaUnavailableError(`embed ${r.status}: ${await r.text().catch(() => "")}`);
  }
  const j = (await r.json()) as { data?: Array<{ embedding: number[]; index: number }>; usage?: { prompt_tokens?: number; total_tokens?: number } };
  if (!j.data || j.data.length !== texts.length) {
    throw new Error(`embed: expected ${texts.length} vectors, got ${j.data?.length}`);
  }
  const vectors = j.data.slice().sort((a, b) => a.index - b.index).map((d) => d.embedding);
  const tokens = j.usage?.total_tokens ?? j.usage?.prompt_tokens;
  for (const v of vectors) {
    if (v.length !== env.embedDim) {
      throw new Error(`embedding dim ${v.length} != expected ${env.embedDim}`);
    }
  }
  if (tokens && tokens > 0) {
    workerEmbedTokens.inc({ backend: env.embedBackend, model: env.embedModel }, tokens);
  }
  return vectors;
}

export async function embed(text: string): Promise<number[]> {
  const [v] = await embedBatch([text]);
  return v;
}

export async function generate(
  model: string,
  prompt: string,
  opts: { format?: "json"; system?: string; temperature?: number; max_tokens?: number } = {},
): Promise<string> {
  const backend = env.generateBackend;
  const labels = { backend, model };
  const t0 = performance.now();
  try {
    if (env.generateBackend !== "openai") {
      throw new Error("Only GENERATE_BACKEND=openai is supported");
    }
    const genKey = env.generateApiKey || (env.generateKeySource === 'embedding' ? env.embedOpenaiApiKey : env.openaiApiKey);
    if (!genKey) throw new Error("OPENAI_API_KEY not set for generate");
    const baseUrl = (env.generateBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const messages: Array<{ role: string; content: string }> = [];
    if (opts.system) messages.push({ role: "system", content: opts.system });
    messages.push({ role: "user", content: prompt });
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: opts.temperature ?? 0.2,
    };
    if (new URL(baseUrl).hostname === 'openrouter.ai') body.reasoning = { effort: 'none' };
    if (opts.format === "json") body.response_format = { type: "json_object" };
    if (opts.max_tokens) body.max_tokens = opts.max_tokens;
    const request = async () => {
      const r = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "User-Agent": "memory-hub-worker/1.0",
          "authorization": `Bearer ${genKey}`,
          "X-Title": "Memory Hub",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      if (!r.ok) throw new OllamaUnavailableError(`generate(openai) HTTP ${r.status}`);
      const j = (await r.json()) as { choices: Array<{ message: { content?: string } }> };
      return j.choices[0]?.message?.content ?? "";
    };

    let content = await request();
    if (!content.trim() && opts.max_tokens) {
      body.max_tokens = Math.min(opts.max_tokens * 3, 4000);
      content = await request();
    }
    workerGenerateRequests.inc({ ...labels, result: "ok" });
    return content;
  } catch (e) {
    workerGenerateRequests.inc({ ...labels, result: "fail" });
    throw e;
  } finally {
    workerGenerateDuration.observe(labels, (performance.now() - t0) / 1000);
  }
}

export function vec(v: number[]): string {
  return `[${v.join(",")}]`;
}
