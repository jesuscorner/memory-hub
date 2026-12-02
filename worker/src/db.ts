// src/db.ts
import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL required");

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const value = parseInt(process.env[name] ?? "", 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(value, max));
}

/** First variable that is set to a non-blank value. docker compose passes
 * `${VAR:-}` as an empty string, so `??` alone would stop at it. */
export function firstEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

function floatEnv(name: string, fallback: number, min: number, max: number): number {
  const value = parseFloat(process.env[name] ?? "");
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(value, max));
}

// max_lifetime: recycles connections every 30 min to avoid corruption
//   (TimeoutNegativeWarning observed after >10 min handlers in postgres.js).
export const sql = postgres(databaseUrl, {
  max: 5,
  idle_timeout: 30,
  max_lifetime: 60 * 30,
  connect_timeout: 10,
  prepare: false,
});

export const env = {
  workerId: process.env.WORKER_ID ?? "worker-1",
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? "",
  // Default embedder = local Ollama (as in .env.example); no fallback to the
  // chat provider's OPENAI_BASE_URL, which serves no 4096-d embedding model.
  embedOpenaiBaseUrl: process.env.EMBED_OPENAI_BASE_URL?.trim() || "http://host.docker.internal:11434/v1",
  embedOpenaiApiKey: firstEnv("EMBED_OPENAI_API_KEY", "OPENAI_FALLBACK_API_KEY", "OPENAI_API_KEY"),
  tikaUrl: process.env.TIKA_URL ?? "http://tika:9998",
  // Defaults match the schema (vector(4096), sql/002) and .env.example.
  embedModel: process.env.EMBED_MODEL?.trim() || "qwen3-embedding:8b",
  embedDim: parseInt(process.env.EMBED_DIM?.trim() || "4096", 10),
  embedBackend: (process.env.EMBED_BACKEND ?? "openai") as "openai",
  embedBatchSize: parseInt(process.env.EMBED_BATCH_SIZE ?? "32", 10),
  vectorBackend: (process.env.VECTOR_BACKEND ?? "postgres") as "postgres" | "qdrant",
  vectorFallback: (process.env.VECTOR_FALLBACK ?? "postgres") as "postgres" | "none",
  qdrantSyncEnabled: (process.env.QDRANT_SYNC_ENABLED ?? "true") === "true",
  qdrantUrl: process.env.QDRANT_URL ?? "http://qdrant:6333",
  qdrantApiKey: process.env.QDRANT_API_KEY ?? "",
  qdrantCollectionMemories: process.env.QDRANT_COLLECTION_MEMORIES ?? "memhub_memories",
  qdrantCollectionChunks: process.env.QDRANT_COLLECTION_CHUNKS ?? "memhub_chunks",
  metricsPort: parseInt(process.env.WORKER_METRICS_PORT ?? "7781", 10),
  rerankModel: process.env.RERANK_MODEL ?? "Qwen3-Reranker-8B",
  classifierModel: process.env.CLASSIFIER_MODEL ?? "Qwen3-4B-Instruct",
  extractorModel: process.env.EXTRACTOR_MODEL ?? "Qwen3-14B-Instruct",
  generateBaseUrl: firstEnv("GENERATE_OPENAI_BASE_URL", "OPENAI_BASE_URL"),
  generateKeySource: process.env.GENERATE_API_KEY_SOURCE ?? 'primary',
  generateApiKey: firstEnv("GENERATE_OPENAI_API_KEY"),
  conversationExtractionFrom: process.env.CONVERSATION_EXTRACTION_FROM || null,
  generateBackend: (process.env.GENERATE_BACKEND ?? "openai") as "openai",
  llmModel: process.env.LLM_MODEL ?? "gpt-4o-mini",
  blobsDir: process.env.BLOBS_DIR ?? "/data/blobs",
  pollIntervalMs: parseInt(process.env.WORKER_POLL_INTERVAL_MS ?? "1000", 10),
  concurrency: parseInt(process.env.WORKER_CONCURRENCY ?? "2", 10),
  extractionMaxMemories: intEnv("EXTRACTION_MAX_MEMORIES", 12, 1, 30),
  extractionMinImportance: floatEnv("EXTRACTION_MIN_IMPORTANCE", 0.55, 0, 1),
  extractionMinConfidence: floatEnv("EXTRACTION_MIN_CONFIDENCE", 0.65, 0, 1),
};
