// src/api/context.ts — POST /context/pack: packs the optimal context for an LLM.
//
// Pipeline:
//   1) searchCore with k≈40 (same mix of memories + chunks)
//   2) dedup by content_hash (memories) and by trimmed content (chunks)
//   3) merge adjacent chunks of the same document_id by chunk_index
//   4) optional cross-encoder rerank
//   5) greedy fill up to token_budget
import type { Scope } from "../db.ts";
import { searchCore, type SearchBody } from "../search/core.ts";
import { rerank } from "../rerank.ts";
import { estimateTokens, type RankedItem } from "../rank.ts";
import { hasReadWindow } from "../memory-access.ts";

interface PackBody extends SearchBody {
  doc_class?: string;
  token_budget?: number;
  model?: string;
  dedup_threshold?: number; // reserved for future fuzzy dedup
  merge_chunks?: boolean;
  intent?: "auto" | "fact_answer" | "agent_wakeup" | "document_qa" | "profile" | "topic_brief";
  cache_ttl_seconds?: number;
  no_cache?: boolean;
  format?: "json" | "block" | "both";
}

const DEFAULT_CACHE_TTL_SECONDS = Math.max(parseInt(process.env.CONTEXT_CACHE_TTL_SECONDS ?? "300", 10), 0);
const CACHE_MAX_ENTRIES = Math.max(parseInt(process.env.CONTEXT_CACHE_MAX_ENTRIES ?? "512", 10), 0);
const contextCache = new Map<string, { expiresAt: number; body: unknown }>();

type PackIntent = NonNullable<PackBody["intent"]>;

// Keyword heuristics in English and Spanish (the languages of the original
// deployment). Callers can always pass `intent` explicitly.
// "Sources" alone is not a topic signal ("which sources mention the contract"
// is a document question), only "multiple/several sources" is.
export function inferIntent(body: PackBody): Exclude<PackIntent, "auto"> {
  const q = (body.query ?? "").toLowerCase();
  if (/\b(contrast|contrasta|multiple sources|several sources|varias fuentes|tema|topic|dossier|cluster|sobre|overview|qué sabemos|que sabemos|estado del arte)\b/u.test(q)) return "topic_brief";
  if (body.include_memories === false || /\b(document|pdf|manual|contract|report|informe|documento|chunk)\b/u.test(q)) return "document_qa";
  if (/\b(wakeup|startup|recap|status|session|what did we do|qué hicimos|resumen)\b/u.test(q)) return "agent_wakeup";
  if (/\b(preference|preferencias?|profile|personal|instruction|instrucciones?|user facts?)\b/u.test(q)) return "profile";
  return "fact_answer";
}

function applyIntentDefaults(body: PackBody, intent: Exclude<PackIntent, "auto">): SearchBody & { token_budget: number } {
  if (intent === "document_qa") {
    return {
      ...body,
      k: Math.min(body.k ?? 50, 80),
      token_budget: Math.max(body.token_budget ?? 2200, 400),
      include_memories: body.include_memories !== false,
      include_documents: true,
      weight_fts: body.weight_fts ?? 0.55,
      weight_vec: body.weight_vec ?? 0.45,
    };
  }
  if (intent === "agent_wakeup") {
    return {
      ...body,
      k: Math.min(body.k ?? 30, 60),
      token_budget: Math.max(body.token_budget ?? 1800, 400),
      include_memories: true,
      include_documents: body.include_documents === true,
      recency_half_life_days: body.recency_half_life_days ?? 21,
      weight_fts: body.weight_fts ?? 0.45,
      weight_vec: body.weight_vec ?? 0.55,
    };
  }
  if (intent === "topic_brief") {
    return {
      ...body,
      k: Math.min(body.k ?? 24, 50),
      token_budget: Math.max(body.token_budget ?? 1600, 400),
      include_memories: true,
      include_documents: body.include_documents === true,
      recency_half_life_days: body.recency_half_life_days ?? 400,
      weight_fts: body.weight_fts ?? 0.4,
      weight_vec: body.weight_vec ?? 0.6,
    };
  }
  if (intent === "profile") {
    return {
      ...body,
      k: Math.min(body.k ?? 24, 60),
      token_budget: Math.max(body.token_budget ?? 1400, 300),
      include_memories: true,
      include_documents: false,
      memory_class: body.memory_class ?? ["preference", "instruction", "fact"],
      weight_fts: body.weight_fts ?? 0.55,
      weight_vec: body.weight_vec ?? 0.45,
    };
  }
  return {
    ...body,
    k: Math.min(body.k ?? 18, 50),
    token_budget: Math.max(body.token_budget ?? 900, 250),
    include_memories: true,
    include_documents: body.include_documents === true,
    weight_fts: body.weight_fts ?? 0.6,
    weight_vec: body.weight_vec ?? 0.4,
  };
}

function cacheKey(scope: Scope, body: PackBody, intent: string): string {
  const stable = Object.keys(body)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      if (key === "no_cache" || key === "cache_ttl_seconds") return acc;
      acc[key] = (body as any)[key];
      return acc;
    }, {});
  return JSON.stringify({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    agentId: scope.agentId,
    projectId: scope.projectId ?? null,
    sessionId: scope.sessionId ?? null,
    intent,
    body: stable,
  });
}

function getCached(key: string): unknown | null {
  const row = contextCache.get(key);
  if (!row) return null;
  if (row.expiresAt <= Date.now()) {
    contextCache.delete(key);
    return null;
  }
  return row.body;
}

function setCached(key: string, ttlSeconds: number, body: unknown): void {
  if (CACHE_MAX_ENTRIES <= 0 || ttlSeconds <= 0) return;
  if (contextCache.size >= CACHE_MAX_ENTRIES) {
    const first = contextCache.keys().next().value;
    if (first) contextCache.delete(first);
  }
  contextCache.set(key, { expiresAt: Date.now() + ttlSeconds * 1000, body });
}

function formatDate(value?: string | null): string {
  if (!value) return "unknown";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return value;
  return d.toISOString().slice(0, 19) + "Z";
}

function validityText(it: RankedItem): string {
  const from = it.validFrom ?? it.observedAt ?? it.created_at;
  const until = it.validUntil ?? null;
  return `${formatDate(from)} - ${until ? formatDate(until) : "present"}`;
}

function renderContextBlock(query: string, intent: string, picked: RankedItem[], used: number, budget: number): string {
  const memories = picked.filter((it) => it.kind === "memory");
  const chunks = picked.filter((it) => it.kind === "chunk");
  const risky = memories.filter((it) =>
    it.truthStatus === "questionable" || it.truthStatus === "incorrect" || it.truthStatus === "outdated" ||
    (it.negativeFeedback ?? 0) > 0 || (it.staleFeedback ?? 0) > 0
  );
  const lines: string[] = [];
  lines.push("# MEMORY HUB CONTEXT BLOCK");
  lines.push(`Query: ${query}`);
  lines.push(`Intent: ${intent}`);
  lines.push(`Token budget: ${used}/${budget}`);
  lines.push("");

  if (risky.length > 0) {
    lines.push("<WARNINGS>");
    for (const it of risky.slice(0, 5)) {
      lines.push(`- Memory ${it.id} has quality warning: truth=${it.truthStatus ?? "unknown"}, negative=${it.negativeFeedback ?? 0}, stale=${it.staleFeedback ?? 0}`);
    }
    lines.push("</WARNINGS>");
    lines.push("");
  }

  if (intent === "topic_brief") {
    lines.push("<TOPIC_DOSSIER>");
    lines.push("Prefer consensus + disputed sources over isolated snippets. Cite who + date.");
    lines.push("</TOPIC_DOSSIER>");
    lines.push("");
  }

  if (memories.length > 0) {
    lines.push(intent === "profile" ? "<PROFILE_FACTS>" : "<FACTS>");
    for (const it of memories) {
      const entities = it.matchedEntities && it.matchedEntities.length > 0 ? `; entities=${it.matchedEntities.slice(0, 5).join(", ")}` : "";
      const feedback = `; useful=${it.positiveFeedback ?? 0}; negative=${it.negativeFeedback ?? 0}; stale=${it.staleFeedback ?? 0}`;
      lines.push(`- ${it.content} (memory_id=${it.id}; valid=${validityText(it)}; truth=${it.truthStatus ?? "unreviewed"}; confidence=${it.confidence ?? "n/a"}; authority=${it.sourceAuthority ?? "n/a"}${feedback}${entities})`);
    }
    lines.push(intent === "profile" ? "</PROFILE_FACTS>" : "</FACTS>");
    lines.push("");
  }

  if (chunks.length > 0) {
    lines.push("<DOCUMENT_EVIDENCE>");
    for (const it of chunks) {
      const loc = `${it.filename ?? it.document_id ?? "document"}${it.chunk_index !== undefined ? `#chunk-${it.chunk_index}` : ""}`;
      lines.push(`- ${it.content} (source=${loc}; document_id=${it.document_id ?? "unknown"})`);
    }
    lines.push("</DOCUMENT_EVIDENCE>");
    lines.push("");
  }

  if (picked.length === 0) {
    lines.push("<NO_RELEVANT_CONTEXT />");
  }
  return lines.join("\n").trim();
}

export async function packContext(scope: Scope, body: PackBody) {
  if (!body.query && (body as any).q) body.query = (body as any).q;
  if (!body.query) return { status: 400, body: { error: "query is required" } };

  const intent = body.intent && body.intent !== "auto" ? body.intent : inferIntent(body);
  const tuned = applyIntentDefaults(body, intent);
  const budget = tuned.token_budget;
  const mergeChunks = body.merge_chunks !== false;
  const wantRerank = body.rerank === true;
  const ttl = body.cache_ttl_seconds ?? DEFAULT_CACHE_TTL_SECONDS;
  const key = cacheKey(scope, tuned, intent);
  if (!body.no_cache) {
    const cached = getCached(key) as any;
    if (cached) return { status: 200, body: { ...cached, cache_hit: true } };
  }

  const core: SearchBody = {
    ...tuned,
    k: Math.min(tuned.k ?? 40, 80),
  };

  const res = await searchCore(scope, core);

  // Dedup memories by content_hash
  const seenMemHash = new Set<string>();
  const memories: RankedItem[] = [];
  for (const m of res.memories) {
    const key = m.content_hash ?? m.content.slice(0, 200);
    if (seenMemHash.has(key)) continue;
    seenMemHash.add(key);
    memories.push(m);
  }

  // Merge adjacent chunks of the same document
  let chunks: RankedItem[] = res.chunks;
  if (mergeChunks) {
    chunks = mergeAdjacentChunks(chunks);
  }

  // Optional rerank applied to the union, keeping the per-kind split for the output
  if (wantRerank) {
    const merged = [...memories, ...chunks];
    const reranked = await rerank(body.query!, merged, merged.length);
    // restore global order while letting the fill follow the new ranking
    const reSorted = reranked;
    memories.length = 0;
    chunks.length = 0;
    for (const it of reSorted) {
      if (it.kind === "memory") memories.push(it);
      else chunks.push(it);
    }
  }

  // Interleaved greedy fill (alternates memory/chunk in joint score order)
  const all = [...memories, ...chunks].sort((a, b) => b.score - a.score);
  const picked: RankedItem[] = [];
  let used = 0;
  let dropped = 0;
  for (const it of all) {
    const t = estimateTokens(it.content);
    if (used + t > budget) {
      dropped++;
      continue;
    }
    picked.push(it);
    used += t;
  }

  let topicBrief: unknown = null;
  // Surface topic clusters for thematic / wakeup packs; light attach for fact answers.
  // Topic clusters are workspace-wide, so they are skipped for project/session/read-window
  // scoped packs to avoid leaking context from outside the requested scope.
  const wantTopics = !hasReadWindow(body) && !body.project_id && !body.session_id &&
    (intent === "topic_brief" || intent === "agent_wakeup" || intent === "fact_answer");
  if (wantTopics) {
    try {
      const { searchTopics } = await import("./topics.ts");
      const k = intent === "topic_brief" ? 3 : 2;
      const found = await searchTopics(scope, { query: body.query!, k });
      const topics = ((found.body as { topics?: Array<{ score?: number; hit_n?: number }> }).topics ?? []) as Array<{ score?: number; hit_n?: number }>;
      const minScore = intent === "topic_brief" ? 0.08 : 0.15;
      // Only attach topics that actually matched the query (hit_n > 0).
      topicBrief = topics.filter((t) => (t.score ?? 0) >= minScore && (t.hit_n ?? 0) > 0);
    } catch (e) {
      console.warn("[pack] topic search failed", e);
    }
  }

  const responseBody = {
    query: body.query,
    intent,
    topics: topicBrief,
    format: body.format ?? "both",
    cache_hit: false,
    tokens_used: used,
    tokens_budget: budget,
    items_dropped: dropped,
    k_returned: picked.length,
    generated_at: new Date().toISOString(),
    items: picked.map((it) =>
      it.kind === "memory"
        ? {
            kind: "memory",
            id: it.id,
            content: it.content,
            score: it.score,
            snippet: it.snippet,
            created_at: it.created_at,
            pinned: it.pinned,
            confidence: it.confidence,
            importance: it.importance,
            truth_status: it.truthStatus,
            observed_at: it.observedAt,
            valid_from: it.validFrom,
            valid_until: it.validUntil,
            source_authority: it.sourceAuthority,
            matched_entities: it.matchedEntities ?? [],
            feedback: {
              useful: it.positiveFeedback ?? 0,
              negative: it.negativeFeedback ?? 0,
              stale: it.staleFeedback ?? 0,
            },
          }
        : {
            kind: "chunk",
            chunk_id: it.id,
            document_id: it.document_id,
            filename: it.filename,
            chunk_index: it.chunk_index,
            content: it.content,
            score: it.score,
            snippet: it.snippet,
            created_at: it.created_at,
          },
    ),
    context_block: renderContextBlock(body.query, intent, picked, used, budget),
  };
  if (!body.no_cache) setCached(key, ttl, responseBody);

  return { status: 200, body: responseBody };
}

function mergeAdjacentChunks(items: RankedItem[]): RankedItem[] {
  if (items.length === 0) return items;
  const byDoc = new Map<string, RankedItem[]>();
  const order: string[] = [];
  for (const it of items) {
    const k = it.document_id ?? `_${it.id}`;
    if (!byDoc.has(k)) {
      byDoc.set(k, []);
      order.push(k);
    }
    byDoc.get(k)!.push(it);
  }
  const out: RankedItem[] = [];
  for (const docId of order) {
    const group = byDoc.get(docId)!.slice().sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));
    let i = 0;
    while (i < group.length) {
      let j = i;
      const merged: RankedItem = { ...group[i] };
      while (
        j + 1 < group.length &&
        (group[j + 1].chunk_index ?? -1) === (group[j].chunk_index ?? -2) + 1
      ) {
        j++;
        merged.content += "\n" + group[j].content;
        if (merged.snippet && group[j].snippet) merged.snippet += " … " + group[j].snippet;
        if (group[j].score > merged.score) merged.score = group[j].score;
      }
      out.push(merged);
      i = j + 1;
    }
  }
  // re-sort by score
  return out.sort((a, b) => b.score - a.score);
}
