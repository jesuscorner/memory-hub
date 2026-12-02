// src/qdrant.ts — Qdrant read client for vector recall.
import { config } from "./config.ts";
import { vectorFallback, vectorSearchDuration, vectorSearchResults } from "./metrics.ts";

export type VectorKind = "memory" | "chunk";

export interface VectorSearchResult {
  id: string;
  score: number;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (config.qdrantApiKey) h["api-key"] = config.qdrantApiKey;
  return h;
}

function collection(kind: VectorKind): string {
  return kind === "memory" ? config.qdrantCollectionMemories : config.qdrantCollectionChunks;
}

function mustMatch(key: string, value: string | null | undefined): unknown[] {
  return value ? [{ key, match: { value } }] : [];
}

export async function searchQdrant(
  kind: VectorKind,
  vector: number[],
  limit: number,
  filters: { workspace_id: string; project_id?: string | null; session_id?: string | null },
): Promise<VectorSearchResult[]> {
  const t0 = performance.now();
  const coll = collection(kind);
  try {
    const must = [
      ...mustMatch("workspace_id", filters.workspace_id),
      ...(kind === "memory" ? mustMatch("status", "active") : []),
      ...mustMatch("project_id", filters.project_id),
      ...(kind === "memory" ? mustMatch("session_id", filters.session_id) : []),
    ];
    const r = await fetch(`${config.qdrantUrl}/collections/${encodeURIComponent(coll)}/points/search`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        vector,
        limit,
        with_payload: false,
        with_vector: false,
        filter: must.length > 0 ? { must } : undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`qdrant search ${r.status}: ${await r.text().catch(() => "")}`);
    const j = (await r.json()) as { result?: Array<{ id: string | number; score: number }> };
    const rows = (j.result ?? []).map((x) => ({ id: String(x.id), score: x.score }));
    vectorSearchResults.inc({ backend: "qdrant", kind }, rows.length);
    return rows;
  } catch (e) {
    vectorFallback.inc({ from: "qdrant", to: config.vectorFallback, reason: (e as Error).name || "error" });
    throw e;
  } finally {
    vectorSearchDuration.observe({ backend: "qdrant", kind }, (performance.now() - t0) / 1000);
  }
}
