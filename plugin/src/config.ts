// src/config.ts — configuration loaded from the environment
function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env: ${name}`);
  return v;
}
function opt(name: string, def: string): string {
  return process.env[name] ?? def;
}
/** Like opt(), but an empty value (e.g. an unset compose variable) also means "use the default". */
function optNonEmpty(name: string, def: string): string {
  const v = process.env[name];
  return v && v.trim() ? v : def;
}

// Default embedder: a local Ollama serving qwen3-embedding:8b (4096-d), the
// same as .env.example. Embeddings do NOT fall back to OPENAI_BASE_URL: the
// default chat provider (OpenAI) serves no 4096-d embedding model.
export const DEFAULT_EMBED_BASE_URL = "http://host.docker.internal:11434/v1";
export const DEFAULT_EMBED_MODEL = "qwen3-embedding:8b";

function secret(name: string): string {
  const v = req(name);
  if (v.length < 32 || v.startsWith("change-me")) {
    throw new Error(`${name} must be a random value of at least 32 characters (see .env.example)`);
  }
  return v;
}

export const config = {
  port: parseInt(opt("PORT", "7780"), 10),
  databaseUrl: req("DATABASE_URL"),
  // Admin token for tenant "default" (user "system"); all other tokens live hashed in api_tokens.
  bootstrapAdminToken: secret("BOOTSTRAP_ADMIN_TOKEN"),
  // Bearer token required by GET /metrics. When unset (or still a change-me
  // placeholder) /metrics refuses every request: it exposes per-tenant labels.
  metricsToken: ((v) => (v.startsWith("change-me") ? "" : v))(opt("METRICS_TOKEN", "")),
  // Only behind a reverse proxy that sets X-Forwarded-For.
  trustProxy: opt("TRUST_PROXY", "false") === "true",
  openaiApiKey: opt("OPENAI_API_KEY", ""),
  openaiBaseUrl: opt("OPENAI_BASE_URL", "https://api.openai.com/v1"),
  // Embeddings may use a different provider (e.g. OpenRouter) than chat
  embedOpenaiBaseUrl: optNonEmpty("EMBED_OPENAI_BASE_URL", DEFAULT_EMBED_BASE_URL),
  embedApiKey: optNonEmpty("EMBED_OPENAI_API_KEY", optNonEmpty("OPENAI_FALLBACK_API_KEY", optNonEmpty("OPENAI_API_KEY", ""))),
  // Defaults match the schema (vector(4096), sql/002) and .env.example.
  embedModel: optNonEmpty("EMBED_MODEL", DEFAULT_EMBED_MODEL),
  embedDim: parseInt(optNonEmpty("EMBED_DIM", "4096"), 10),
  embedBackend: (opt("EMBED_BACKEND", "openai") as "openai"),
  embedBatchSize: parseInt(opt("EMBED_BATCH_SIZE", "32"), 10),
  vectorBackend: (opt("VECTOR_BACKEND", "postgres") as "postgres" | "qdrant"),
  vectorFallback: (opt("VECTOR_FALLBACK", "postgres") as "postgres" | "none"),
  qdrantUrl: opt("QDRANT_URL", "http://qdrant:6333"),
  qdrantApiKey: opt("QDRANT_API_KEY", ""),
  qdrantCollectionMemories: opt("QDRANT_COLLECTION_MEMORIES", "memhub_memories"),
  qdrantCollectionChunks: opt("QDRANT_COLLECTION_CHUNKS", "memhub_chunks"),
  rerankModel: opt("RERANK_MODEL", ""),
  rerankMode: (opt("RERANK_MODE", "batch") as "batch" | "single"),
  rerankBackend: (opt("RERANK_BACKEND", "openai") as "openai"),
  rerankTopN: Math.max(1, Math.min(parseInt(opt("RERANK_TOP_N", "30"), 10), 100)),
  blobsDir: opt("BLOBS_DIR", "/data/blobs"),
};

/** Startup warnings for embedding settings that cannot work with the 4096-d schema. */
export function embedConfigWarnings(c: Pick<typeof config, "embedOpenaiBaseUrl" | "embedModel" | "embedDim">): string[] {
  const out: string[] = [];
  if (/(^|\/\/)api\.openai\.com(\/|$)/.test(c.embedOpenaiBaseUrl)) {
    out.push(`EMBED_OPENAI_BASE_URL points to OpenAI, which serves no ${c.embedDim}-d embedding model for ${c.embedModel}; set it to an endpoint serving a 4096-d model (see .env.example)`);
  }
  if (c.embedDim !== 4096) out.push(`EMBED_DIM=${c.embedDim} does not match the vector(4096) schema`);
  return out;
}
