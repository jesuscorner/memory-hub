// src/api/search.ts — thin HTTP handler over the shared search engine.
import type { Scope } from "../db.ts";
import { searchDuration } from "../metrics.ts";
import type { RankedItem } from "../rank.ts";
import { rerank } from "../rerank.ts";
import { searchCore, type SearchBody } from "../search/core.ts";

export type { SearchBody, SearchResults } from "../search/core.ts";

/** /search handler: applies searchCore + rerank and returns the expected flat shape. */
export async function search(scope: Scope, body: SearchBody) {
  if (!body.query && (body as any).q) body.query = (body as any).q;
  if (!body.query) return { status: 400, body: { error: "query is required" } };
  const k = Math.min(Math.max(body.k ?? 10, 1), 100);
  const t0 = performance.now();
  body.doc_class = (body as any).doc_class ?? body.doc_class;
  const core = await searchCore(scope, body);

  if (body.rerank) {
    if (core.memories.length > 0) core.memories = await rerank(body.query, core.memories, k);
    if (core.chunks.length > 0) core.chunks = await rerank(body.query, core.chunks, k);
  }
  searchDuration.observe({ stage: "total", rerank: body.rerank ? "1" : "0" }, (performance.now() - t0) / 1000);

  return {
    status: 200,
    body: {
      memories: core.memories.map(projectMemory),
      chunks: core.chunks.map(projectChunk),
    },
  };
}

function projectMemory(r: RankedItem) {
  return {
    id: r.id,
    content: r.content,
    score: r.score,
    snippet: r.snippet,
    pinned: r.pinned,
    created_at: r.created_at,
  };
}

function projectChunk(r: RankedItem) {
  return {
    chunk_id: r.id,
    document_id: r.document_id,
    filename: r.filename,
    content: r.content,
    chunk_index: r.chunk_index,
    score: r.score,
    snippet: r.snippet,
    created_at: r.created_at,
  };
}
