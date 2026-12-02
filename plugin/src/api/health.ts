// src/api/health.ts
import { sql } from "../db.ts";
import { config } from "../config.ts";
import { registry } from "../metrics.ts";

const EMBED_HEALTH_CACHE_MS = 60_000;
let embedHealthCache: { checkedAt: number; ok: boolean } | undefined;

export async function livez() {
  return { status: 200, body: { ok: true } };
}

export async function readyz() {
  try {
    await sql`SELECT 1`;
    return { status: 200, body: { ok: true, db: true } };
  } catch (e) {
    console.error(`[readyz] db check failed: ${(e as Error).message}`);
    return { status: 503, body: { ok: false, db: false } };
  }
}

export async function healthz() {
  let dbOk = false;
  try {
    await sql`SELECT 1`;
    dbOk = true;
  } catch (e) {
    console.error(`[healthz] db check failed: ${(e as Error).message}`);
    return { status: 503, body: { ok: false, db: false } };
  }

  let embedOk = false;
  if (config.embedApiKey || config.openaiApiKey) {
    const now = Date.now();
    if (embedHealthCache && now - embedHealthCache.checkedAt < EMBED_HEALTH_CACHE_MS) {
      embedOk = embedHealthCache.ok;
    } else {
      try {
        const apiKey = config.embedApiKey || config.openaiApiKey;
        const base = (config.embedOpenaiBaseUrl || config.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
        const r = await fetch(`${base}/embeddings`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "X-Title": "Memory Hub",
          },
          body: JSON.stringify({ model: config.embedModel, input: ["health"] }),
          signal: AbortSignal.timeout(10_000),
        });
        embedOk = r.ok;
        if (!r.ok) console.warn(`[health] embed probe ${r.status}`);
      } catch {
        embedOk = false;
      }
      embedHealthCache = { checkedAt: now, ok: embedOk };
    }
  }

  let qdrantOk: boolean | null = null;
  if (config.vectorBackend === "qdrant") {
    try {
      const headers: Record<string, string> = {};
      if (config.qdrantApiKey) headers["api-key"] = config.qdrantApiKey;
      const r = await fetch(`${config.qdrantUrl}/readyz`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      qdrantOk = r.ok;
    } catch {
      qdrantOk = false;
    }
  }

  // The embedding provider is an external dependency and can momentarily
  // throttle or time out without making the API, its canonical database, or
  // the configured vector backend unavailable. Keep that signal visible to
  // operators, but do not turn it into a false service outage.
  const allOk = dbOk && (qdrantOk === null || qdrantOk);
  return {
    status: allOk ? 200 : 503,
    body: {
      ok: allOk,
      degraded: allOk && !embedOk,
      db: dbOk,
      embed_api: embedOk,
      vector_backend: config.vectorBackend,
      qdrant: qdrantOk,
    },
  };
}

interface MetricsSnapshot {
  memories: number; documents: number; chunks: number; jobs_pending: number; jobs_failed: number;
  by_workspace: Record<string, number>; by_agent: Record<string, number>; by_class: Record<string, number>;
  by_origin: Record<string, number>; by_status: Record<string, number>;
  memory_tokens_estimated: number; chunk_tokens_estimated: number;
  by_model: Array<{ model: string; dim: number; n: number }>;
  with_emb: number; without_emb: number;
  qdrant: Array<{ kind: string; unsynced: number; errors: number }>;
  jobs: Array<{ kind: string; status: string; n: number }>;
}

export async function metrics() {
  // Instance-wide aggregates come from a SECURITY DEFINER function (sql/029):
  // the API role itself is confined by RLS and would only see empty tables.
  const [{ snapshot: m }] = await sql<Array<{ snapshot: MetricsSnapshot }>>`SELECT memhub_metrics_snapshot() AS snapshot`;
  const s = m;
  const entries = (o: Record<string, number>) => Object.entries(o ?? {});
  const byWs = entries(m.by_workspace).map(([workspace_id, n]) => ({ workspace_id, n }));
  const byAgent = entries(m.by_agent).map(([agent_id, n]) => ({ agent_id, n }));
  const byClass = entries(m.by_class).map(([memory_class, n]) => ({ memory_class, n }));
  const byOrigin = entries(m.by_origin).map(([origin, n]) => ({ origin, n }));
  const byStatus = entries(m.by_status).map(([status, n]) => ({ status, n }));
  const indexedTokens = [{ memory_tokens_estimated: Number(m.memory_tokens_estimated), chunk_tokens_estimated: Number(m.chunk_tokens_estimated) }];
  const byModel = m.by_model ?? [];
  const cov = [{ with_emb: m.with_emb, without_emb: m.without_emb }];
  const qdrant = m.qdrant ?? [];
  const jobs = m.jobs ?? [];

  const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines: string[] = [];
  const h = (name: string, help: string, type = "gauge") => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
  };

  h("memhub_memories", "Active memories (total)");
  lines.push(`memhub_memories ${s.memories}`);
  h("memhub_documents", "Active documents");
  lines.push(`memhub_documents ${s.documents}`);
  h("memhub_chunks", "Document chunks");
  lines.push(`memhub_chunks ${s.chunks}`);
  h("memhub_jobs_pending", "Pending ingestion jobs");
  lines.push(`memhub_jobs_pending ${s.jobs_pending}`);
  h("memhub_jobs_failed", "Failed ingestion jobs");
  lines.push(`memhub_jobs_failed ${s.jobs_failed}`);

  h("memhub_memories_by_workspace", "Active memories per workspace");
  for (const r of byWs) {
    lines.push(`memhub_memories_by_workspace{workspace="${esc(r.workspace_id)}"} ${r.n}`);
  }

  h("memhub_memories_by_agent", "Active memories per agent");
  for (const r of byAgent) {
    lines.push(`memhub_memories_by_agent{agent="${esc(r.agent_id ?? "none")}"} ${r.n}`);
  }

  h("memhub_memories_by_class", "Active memories per memory_class");
  for (const r of byClass) {
    lines.push(`memhub_memories_by_class{memory_class="${esc(r.memory_class)}"} ${r.n}`);
  }

  h("memhub_memories_by_origin", "Active memories per origin");
  for (const r of byOrigin) {
    lines.push(`memhub_memories_by_origin{origin="${esc(r.origin)}"} ${r.n}`);
  }

  h("memhub_memories_by_status", "Memories per status");
  for (const r of byStatus) {
    lines.push(`memhub_memories_by_status{status="${esc(r.status)}"} ${r.n}`);
  }

  h("memhub_indexed_memory_tokens_estimated", "Estimated tokens in active memories with embeddings (chars/4)");
  lines.push(`memhub_indexed_memory_tokens_estimated ${indexedTokens[0].memory_tokens_estimated}`);
  h("memhub_indexed_chunk_tokens_estimated", "Estimated/stored tokens in document chunks with embeddings");
  lines.push(`memhub_indexed_chunk_tokens_estimated ${indexedTokens[0].chunk_tokens_estimated}`);
  h("memhub_indexed_tokens_total_estimated", "Estimated total tokens indexed in Memory-Hub embeddings");
  lines.push(`memhub_indexed_tokens_total_estimated ${indexedTokens[0].memory_tokens_estimated + indexedTokens[0].chunk_tokens_estimated}`);

  h("memhub_embeddings_by_model", "Memory embeddings per model");
  for (const r of byModel) {
    lines.push(
      `memhub_embeddings_by_model{model="${esc(r.model)}",dim="${r.dim}"} ${r.n}`,
    );
  }

  h("memhub_embedding_coverage_with", "Memories WITH embedding");
  lines.push(`memhub_embedding_coverage_with ${cov[0].with_emb}`);
  h("memhub_embedding_coverage_without", "Memories WITHOUT embedding");
  lines.push(`memhub_embedding_coverage_without ${cov[0].without_emb}`);
  h("memhub_embedding_coverage_ratio", "Active memory embedding coverage ratio");
  const covTotal = cov[0].with_emb + cov[0].without_emb;
  lines.push(`memhub_embedding_coverage_ratio ${covTotal > 0 ? cov[0].with_emb / covTotal : 1}`);

  h("memhub_qdrant_unsynced", "Embeddings not yet synced to Qdrant by kind");
  for (const r of qdrant) {
    lines.push(`memhub_qdrant_unsynced{kind="${esc(r.kind)}"} ${r.unsynced}`);
  }
  h("memhub_qdrant_sync_errors", "Embeddings with Qdrant sync errors by kind");
  for (const r of qdrant) {
    lines.push(`memhub_qdrant_sync_errors{kind="${esc(r.kind)}"} ${r.errors}`);
  }

  h("memhub_jobs", "Ingestion jobs grouped by kind+status");
  for (const r of jobs) {
    lines.push(`memhub_jobs{kind="${esc(r.kind)}",status="${esc(r.status)}"} ${r.n}`);
  }

  return { status: 200, body: lines.join("\n") + "\n" + registry.render(), contentType: "text/plain; version=0.0.4" };
}
