// src/search/core.ts — shared search engine for /search and /context/pack.
import { withScope, type Scope } from "../db.ts";
import { memoryVisibility, memoryReadWindow, hasReadWindow, type ReadWindowInput } from "../memory-access.ts";
import { config } from "../config.ts";
import { embed, vectorLiteral } from "../embed.ts";
import {
  searchDuration,
  searchDegraded,
  vectorFallback,
  vectorSearchDuration,
  vectorSearchResults,
} from "../metrics.ts";
import { searchQdrant } from "../qdrant.ts";
import {
  fuseRRF,
  applyRecencyDecay,
  applyPinnedFirst,
  applyMmr,
  applyMinScore,
  type RankedItem,
} from "../rank.ts";

export interface SearchBody extends ReadWindowInput {
  query: string;
  agent_id?: string;
  k?: number;
  include_documents?: boolean;
  include_memories?: boolean;
  rerank?: boolean;
  // back-compat / memory filters
  project_id?: string | null;
  session_id?: string | null;
  min_importance?: number;
  min_confidence?: number;
  origins?: string[];
  types?: string[];
  memory_class?: string[];
  scopes?: Array<"private" | "workspace" | "shared" | "public">;
  tags?: string[];
  max_age_days?: number;
  doc_class?: string;
  // ranking knobs
  min_score?: number;
  mmr_lambda?: number;
  recency_half_life_days?: number;
  weight_fts?: number;
  weight_vec?: number;
  pinned_first?: boolean;
  as_of?: string;
  include_expired?: boolean;
  use_graph?: boolean;
}

export interface SearchResults {
  memories: RankedItem[];
  chunks: RankedItem[];
}

const HEADLINE_OPTS = "StartSel=⟦,StopSel=⟧,MaxFragments=2,MaxWords=25,MinWords=5";

// Generic English function words dropped from the lexical term list. The FTS
// query itself always uses the caller's text verbatim; this list only trims
// the per-term ILIKE matching and the entity/topic boosts.
const STOP_WORDS = new Set([
  "about", "above", "after", "again", "also", "been", "before", "being", "below",
  "between", "both", "could", "does", "doing", "down", "during", "each", "even",
  "every", "from", "further", "have", "having", "here", "into", "just", "like",
  "many", "more", "most", "much", "must", "only", "other", "over", "same", "should",
  "some", "such", "than", "that", "their", "theirs", "them", "then", "there",
  "these", "they", "this", "those", "through", "under", "until", "very", "were",
  "what", "when", "where", "which", "while", "will", "with", "would", "your",
  "yours", "still", "today",
]);

/**
 * Lexical terms of a query: its words longer than three characters, minus
 * stopwords, de-duplicated. No synonyms or domain-specific expansion.
 */
export function keywordTerms(query: string): string[] {
  const terms = query
    .split(/\W+/)
    .filter((t) => t.length > 3 && !STOP_WORDS.has(t.toLowerCase()));
  return [...new Set(terms)].slice(0, 16);
}

function dedupeRows<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

function applyLexicalBoost<T extends RankedItem>(items: T[], ranks: Map<string, number>): T[] {
  if (ranks.size === 0) return items;
  return items
    .map((item) => {
      const rank = ranks.get(item.id) ?? 0;
      if (rank <= 0) return item;
      return { ...item, score: item.score + Math.min(rank, 5) * 0.003 };
    })
    .sort((a, b) => b.score - a.score);
}

function applyQualityBoost<T extends RankedItem>(items: T[]): T[] {
  return items
    .map((item) => {
      if (item.kind !== "memory") return item;
      const confidence = Math.max(0, Math.min(item.confidence ?? 0.5, 1));
      const importance = Math.max(0, Math.min(item.importance ?? 0.5, 1));
      const sourceAuthority = Math.max(0, Math.min(item.sourceAuthority ?? 0.5, 1));
      const positive = Math.min(item.positiveFeedback ?? 0, 5);
      const negative = Math.min((item.negativeFeedback ?? 0) + (item.staleFeedback ?? 0), 5);
      const truthPenalty = item.truthStatus === "incorrect" || item.truthStatus === "outdated"
        ? 0.02
        : item.truthStatus === "questionable"
          ? 0.006
          : 0;
      const boost = confidence * 0.0015 + importance * 0.0015 + sourceAuthority * 0.001 + positive * 0.001 - negative * 0.004 - truthPenalty;
      return { ...item, score: item.score + boost };
    })
    .sort((a, b) => b.score - a.score);
}

function applyEntityBoost<T extends RankedItem>(items: T[], graph: Map<string, { boost: number; entities: string[] }>): T[] {
  if (graph.size === 0) return items;
  return items
    .map((item) => {
      if (item.kind !== "memory") return item;
      const row = graph.get(item.id);
      if (!row) return item;
      return {
        ...item,
        score: item.score + Math.min(row.boost, 5) * 0.0025,
        entityBoost: row.boost,
        matchedEntities: row.entities,
      };
    })
    .sort((a, b) => b.score - a.score);
}

/** Shared pipeline — returns ranked lists before the cross-encoder rerank. */
export async function searchCore(scope: Scope, body: SearchBody): Promise<SearchResults> {
  const k = Math.min(Math.max(body.k ?? 10, 1), 100);
  const includeMems = body.include_memories !== false;
  const includeDocs = body.include_documents !== false;
  const halfLife = body.recency_half_life_days ?? 30;
  const mmrLambda = body.mmr_lambda ?? 0.6;
  const wFts = body.weight_fts ?? 0.5;
  const wVec = body.weight_vec ?? 0.5;
  const pinnedFirst = body.pinned_first !== false;
  const metricLabels = { rerank: body.rerank ? "1" : "0" };

  const lexicalTerms = keywordTerms(body.query);
  const ftsQuery = body.query.slice(0, 1000);
  const tEmbed = performance.now();
  const vec = await embed(body.query);
  searchDuration.observe({ ...metricLabels, stage: "embed" }, (performance.now() - tEmbed) / 1000);
  if (!vec) searchDegraded.inc({ reason: "no_vector" });

  return await withScope(scope, async (tx) => {
    const out: SearchResults = { memories: [], chunks: [] };

    if (includeMems) {
      const tMemory = performance.now();
      const projId = body.project_id ?? null;
      const sessionId = body.session_id ?? null;
      const minImp = body.min_importance;
      const minConf = body.min_confidence;
      const origins = body.origins && body.origins.length > 0 ? body.origins : null;
      const types = body.types && body.types.length > 0 ? body.types : null;
      const classes = body.memory_class && body.memory_class.length > 0 ? body.memory_class : null;
      const scopes = body.scopes && body.scopes.length > 0 ? body.scopes : null;
      const tags = body.tags && body.tags.length > 0 ? body.tags : null;
      const maxAge = body.max_age_days;
      const asOf = body.as_of ?? null;
      const includeExpired = body.include_expired === true;
      // Enforce visibility rules explicitly (RLS is bypassed by superuser role).
      // Mirrors the mem_read RLS policy: workspace/public always visible;
      // private only to own agent; shared only with explicit grant; main agent sees all.
      const agentId = scope.agentId;
      const workspaceId = scope.workspaceId;
      const scopeVisibility = tx`${memoryVisibility(tx, scope)}
        ${memoryReadWindow(tx, body)}
        AND (${body.agent_id ?? null}::text IS NULL OR m.agent_id = ${body.agent_id ?? null})`;
      const temporalVisibility = includeExpired ? tx`` : tx`
        AND (m.valid_from IS NULL OR m.valid_from <= COALESCE(${asOf}::timestamptz, now()))
        AND (m.valid_until IS NULL OR m.valid_until > COALESCE(${asOf}::timestamptz, now()))
        AND (m.expires_at IS NULL OR m.expires_at > now())
      `;

      const graphRows = body.use_graph !== false && lexicalTerms.length > 0 ? await tx<Array<{ id: string; entity_boost: number; matched_entities: string[] }>>`
        SELECT em.source_id::text AS id,
               LEAST(count(DISTINCT e.id), 5)::int AS entity_boost,
               array_agg(DISTINCT e.canonical_name ORDER BY e.canonical_name) AS matched_entities
        FROM entities e
        JOIN entity_mentions em ON em.entity_id = e.id
        WHERE e.workspace_id = ${workspaceId}
          AND em.source_type = 'memory'
          AND EXISTS (
            SELECT 1 FROM unnest(${lexicalTerms}::text[]) AS t(term)
            WHERE e.normalized_name ILIKE '%' || lower(t.term) || '%'
               OR e.canonical_name ILIKE '%' || t.term || '%'
               OR EXISTS (
                 SELECT 1 FROM unnest(COALESCE(e.aliases, ARRAY[]::text[])) AS a(alias)
                 WHERE alias ILIKE '%' || t.term || '%'
               )
          )
        GROUP BY em.source_id
        LIMIT 500
      ` : [];
      const graphBoosts = new Map(graphRows.map((r) => [r.id, { boost: r.entity_boost, entities: r.matched_entities ?? [] }]));

      const clusterRows = body.use_graph !== false && lexicalTerms.length > 0 ? await tx<Array<{ id: string; boost: number }>>`
        SELECT tcm.memory_id::text AS id, LEAST(count(DISTINCT tc.id), 3)::int AS boost
        FROM topic_clusters tc
        JOIN topic_cluster_members tcm ON tcm.cluster_id = tc.id
        WHERE tc.workspace_id = ${workspaceId}
          AND EXISTS (
            SELECT 1 FROM unnest(${lexicalTerms}::text[]) AS t(term)
            WHERE tc.label ILIKE '%' || t.term || '%' OR COALESCE(tc.summary,'') ILIKE '%' || t.term || '%'
          )
        GROUP BY tcm.memory_id
        LIMIT 500
      ` : [];
      for (const row of clusterRows) {
        const prev = graphBoosts.get(row.id);
        graphBoosts.set(row.id, { boost: (prev?.boost ?? 0) + row.boost, entities: prev?.entities ?? [] });
      }

      type MemFtsRow = {
        id: string;
        content: string;
        rank: number;
        pinned: boolean;
        created_at: string;
        content_hash: string;
        snippet: string;
        confidence: number;
        importance: number;
        truth_status: string;
        positive_feedback: number;
        negative_feedback: number;
        stale_feedback: number;
        observed_at: string;
        valid_from: string | null;
        valid_until: string | null;
        source_authority: number;
      };
      const ftsMem = await tx<MemFtsRow[]>`
        SELECT m.id::text, m.content,
               ts_rank(to_tsvector('simple', m.normalized_content), plainto_tsquery('simple', ${ftsQuery})) AS rank,
               m.pinned, m.created_at::text, m.content_hash,
               ts_headline('simple', m.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet,
               m.confidence, m.importance, m.truth_status::text,
               m.observed_at::text, m.valid_from::text, m.valid_until::text, m.source_authority,
               COALESCE(fb.positive_feedback, 0)::int AS positive_feedback,
               COALESCE(fb.negative_feedback, 0)::int AS negative_feedback,
               COALESCE(fb.stale_feedback, 0)::int AS stale_feedback
        FROM memories m
        LEFT JOIN LATERAL (
          SELECT
            count(*) FILTER (WHERE feedback = 'useful') AS positive_feedback,
            count(*) FILTER (WHERE feedback IN ('wrong', 'irrelevant')) AS negative_feedback,
            count(*) FILTER (WHERE feedback = 'stale') AS stale_feedback
          FROM memory_feedback mf WHERE mf.memory_id = m.id
        ) fb ON true
        WHERE m.status = 'active'
          AND to_tsvector('simple', m.normalized_content) @@ plainto_tsquery('simple', ${ftsQuery})
          ${scopeVisibility}
          ${temporalVisibility}
          ${projId ? tx`AND m.project_id = ${projId}` : tx``}
          ${sessionId ? tx`AND m.session_id = ${sessionId}` : tx``}
          ${minImp !== undefined ? tx`AND m.importance >= ${minImp}` : tx``}
          ${minConf !== undefined ? tx`AND m.confidence >= ${minConf}` : tx``}
          ${origins ? tx`AND m.origin = ANY(${origins})` : tx``}
          ${types ? tx`AND m.type = ANY(${types})` : tx``}
          ${classes ? tx`AND m.memory_class::text = ANY(${classes})` : tx``}
          ${scopes ? tx`AND m.scope::text = ANY(${scopes})` : tx``}
          ${maxAge !== undefined ? tx`AND m.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
          ${tags ? tx`AND EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND t.tag = ANY(${tags}))` : tx``}
        ORDER BY rank DESC LIMIT ${k * 3}
      `;

      const lexMem = lexicalTerms.length > 0 ? await tx<MemFtsRow[]>`
        SELECT m.id::text, m.content,
               (
                 SELECT count(*)::real
                 FROM unnest(${lexicalTerms}::text[]) AS t(term)
                 WHERE m.normalized_content ILIKE '%' || lower(t.term) || '%'
                    OR m.content ILIKE '%' || t.term || '%'
               ) AS rank,
               m.pinned, m.created_at::text, m.content_hash,
               left(m.content, 500) AS snippet,
               m.confidence, m.importance, m.truth_status::text,
               m.observed_at::text, m.valid_from::text, m.valid_until::text, m.source_authority,
               COALESCE(fb.positive_feedback, 0)::int AS positive_feedback,
               COALESCE(fb.negative_feedback, 0)::int AS negative_feedback,
               COALESCE(fb.stale_feedback, 0)::int AS stale_feedback
        FROM memories m
        LEFT JOIN LATERAL (
          SELECT
            count(*) FILTER (WHERE feedback = 'useful') AS positive_feedback,
            count(*) FILTER (WHERE feedback IN ('wrong', 'irrelevant')) AS negative_feedback,
            count(*) FILTER (WHERE feedback = 'stale') AS stale_feedback
          FROM memory_feedback mf WHERE mf.memory_id = m.id
        ) fb ON true
        WHERE m.status = 'active'
          AND EXISTS (
            SELECT 1 FROM unnest(${lexicalTerms}::text[]) AS t(term)
            WHERE m.normalized_content ILIKE '%' || lower(t.term) || '%'
               OR m.content ILIKE '%' || t.term || '%'
          )
          ${scopeVisibility}
          ${temporalVisibility}
          ${projId ? tx`AND m.project_id = ${projId}` : tx``}
          ${sessionId ? tx`AND m.session_id = ${sessionId}` : tx``}
          ${minImp !== undefined ? tx`AND m.importance >= ${minImp}` : tx``}
          ${minConf !== undefined ? tx`AND m.confidence >= ${minConf}` : tx``}
          ${origins ? tx`AND m.origin = ANY(${origins})` : tx``}
          ${types ? tx`AND m.type = ANY(${types})` : tx``}
          ${classes ? tx`AND m.memory_class::text = ANY(${classes})` : tx``}
          ${scopes ? tx`AND m.scope::text = ANY(${scopes})` : tx``}
          ${maxAge !== undefined ? tx`AND m.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
          ${tags ? tx`AND EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND t.tag = ANY(${tags}))` : tx``}
        ORDER BY rank DESC, m.created_at DESC LIMIT ${k * 3}
      ` : [];

      type MemVecRow = MemFtsRow & { sim: number; emb_small: number[] | null };
      let vecMem: MemVecRow[] = [];
      if (vec) {
        const probe = Math.max(k * 8, 64);
        let usedQdrant = false;
        // Qdrant candidates do not include the caller ACL window. For narrowed reads,
        // rank in PostgreSQL after applying the same filters as lexical recall.
        if (config.vectorBackend === "qdrant" && !hasReadWindow(body)) {
          try {
            const cand = await searchQdrant("memory", vec, probe, {
              workspace_id: scope.workspaceId,
              project_id: projId,
              session_id: sessionId,
            });
            if (cand.length > 0) {
              const ids = cand.map((c) => c.id);
              vecMem = await tx<MemVecRow[]>`
                SELECT m.id::text, m.content,
                       0::real AS rank,
                       m.pinned, m.created_at::text, m.content_hash,
                       ts_headline('simple', m.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet,
                       1 - (e.embedding <=> ${vectorLiteral(vec)}::vector) AS sim,
                       e.embedding_small::real[] AS emb_small,
                       m.confidence, m.importance, m.truth_status::text,
                       m.observed_at::text, m.valid_from::text, m.valid_until::text, m.source_authority,
                       COALESCE(fb.positive_feedback, 0)::int AS positive_feedback,
                       COALESCE(fb.negative_feedback, 0)::int AS negative_feedback,
                       COALESCE(fb.stale_feedback, 0)::int AS stale_feedback
                FROM memories m
                JOIN memory_embeddings e ON e.memory_id = m.id
                LEFT JOIN LATERAL (
                  SELECT
                    count(*) FILTER (WHERE feedback = 'useful') AS positive_feedback,
                    count(*) FILTER (WHERE feedback IN ('wrong', 'irrelevant')) AS negative_feedback,
                    count(*) FILTER (WHERE feedback = 'stale') AS stale_feedback
                  FROM memory_feedback mf WHERE mf.memory_id = m.id
                ) fb ON true
                WHERE m.id = ANY(${ids}::uuid[])
                  AND m.status = 'active'
                  ${scopeVisibility}
                  ${temporalVisibility}
                  ${projId ? tx`AND m.project_id = ${projId}` : tx``}
                  ${sessionId ? tx`AND m.session_id = ${sessionId}` : tx``}
                  ${minImp !== undefined ? tx`AND m.importance >= ${minImp}` : tx``}
                  ${minConf !== undefined ? tx`AND m.confidence >= ${minConf}` : tx``}
                  ${origins ? tx`AND m.origin = ANY(${origins})` : tx``}
                  ${types ? tx`AND m.type = ANY(${types})` : tx``}
                  ${classes ? tx`AND m.memory_class::text = ANY(${classes})` : tx``}
                  ${scopes ? tx`AND m.scope::text = ANY(${scopes})` : tx``}
                  ${maxAge !== undefined ? tx`AND m.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
                  ${tags ? tx`AND EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND t.tag = ANY(${tags}))` : tx``}
                ORDER BY e.embedding <=> ${vectorLiteral(vec)}::vector
                LIMIT ${k * 3}
              `;
            }
            usedQdrant = vecMem.length > 0 || config.vectorFallback !== "postgres";
            if (!usedQdrant) vectorFallback.inc({ from: "qdrant", to: "postgres", reason: "empty" });
          } catch (e) {
            if (config.vectorFallback !== "postgres") throw e;
            console.warn(`[search] qdrant memory recall failed, falling back to pgvector: ${(e as Error).message}`);
          }
        }
        if (!usedQdrant) {
          const tVec = performance.now();
          vecMem = await tx<MemVecRow[]>`
            WITH cand AS (
              SELECT e.memory_id AS id
              FROM memories m
              JOIN memory_embeddings e ON e.memory_id = m.id
              WHERE m.status = 'active' AND e.embedding_small IS NOT NULL
                ${scopeVisibility}
                ${temporalVisibility}
                ${projId ? tx`AND m.project_id = ${projId}` : tx``}
                ${sessionId ? tx`AND m.session_id = ${sessionId}` : tx``}
                ${minImp !== undefined ? tx`AND m.importance >= ${minImp}` : tx``}
                ${minConf !== undefined ? tx`AND m.confidence >= ${minConf}` : tx``}
                ${origins ? tx`AND m.origin = ANY(${origins})` : tx``}
                ${types ? tx`AND m.type = ANY(${types})` : tx``}
                ${classes ? tx`AND m.memory_class::text = ANY(${classes})` : tx``}
                ${scopes ? tx`AND m.scope::text = ANY(${scopes})` : tx``}
                ${maxAge !== undefined ? tx`AND m.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
                ${tags ? tx`AND EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND t.tag = ANY(${tags}))` : tx``}
              ORDER BY e.embedding_small <=> matryoshka_1024(${vectorLiteral(vec)}::vector)
              LIMIT ${probe}
            )
            SELECT m.id::text, m.content,
                   0::real AS rank,
                   m.pinned, m.created_at::text, m.content_hash,
                   ts_headline('simple', m.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet,
                   1 - (e.embedding <=> ${vectorLiteral(vec)}::vector) AS sim,
                   e.embedding_small::real[] AS emb_small,
                   m.confidence, m.importance, m.truth_status::text,
                   m.observed_at::text, m.valid_from::text, m.valid_until::text, m.source_authority,
                   COALESCE(fb.positive_feedback, 0)::int AS positive_feedback,
                   COALESCE(fb.negative_feedback, 0)::int AS negative_feedback,
                   COALESCE(fb.stale_feedback, 0)::int AS stale_feedback
            FROM cand c
            JOIN memories m ON m.id = c.id
            JOIN memory_embeddings e ON e.memory_id = m.id
            LEFT JOIN LATERAL (
              SELECT
                count(*) FILTER (WHERE feedback = 'useful') AS positive_feedback,
                count(*) FILTER (WHERE feedback IN ('wrong', 'irrelevant')) AS negative_feedback,
                count(*) FILTER (WHERE feedback = 'stale') AS stale_feedback
              FROM memory_feedback mf WHERE mf.memory_id = m.id
            ) fb ON true
            ORDER BY e.embedding <=> ${vectorLiteral(vec)}::vector
            LIMIT ${k * 3}
          `;
          vectorSearchDuration.observe({ backend: "postgres", kind: "memory" }, (performance.now() - tVec) / 1000);
          vectorSearchResults.inc({ backend: "postgres", kind: "memory" }, vecMem.length);
        }
      }

      const ftsItems: RankedItem[] = dedupeRows([...lexMem, ...ftsMem]).map((r) => ({
        kind: "memory" as const,
        id: r.id,
        content: r.content,
        score: 0,
        ftsRank: r.rank,
        pinned: r.pinned,
        created_at: r.created_at,
        content_hash: r.content_hash,
        snippet: r.snippet,
        confidence: r.confidence,
        importance: r.importance,
        truthStatus: r.truth_status,
        positiveFeedback: r.positive_feedback,
        negativeFeedback: r.negative_feedback,
        staleFeedback: r.stale_feedback,
        observedAt: r.observed_at,
        validFrom: r.valid_from,
        validUntil: r.valid_until,
        sourceAuthority: r.source_authority,
      }));
      const vecItems: RankedItem[] = vecMem.map((r) => ({
        kind: "memory" as const,
        id: r.id,
        content: r.content,
        score: 0,
        vecSim: r.sim,
        pinned: r.pinned,
        created_at: r.created_at,
        content_hash: r.content_hash,
        snippet: r.snippet,
        embeddingSmall: r.emb_small ?? undefined,
        confidence: r.confidence,
        importance: r.importance,
        truthStatus: r.truth_status,
        positiveFeedback: r.positive_feedback,
        negativeFeedback: r.negative_feedback,
        staleFeedback: r.stale_feedback,
        observedAt: r.observed_at,
        validFrom: r.valid_from,
        validUntil: r.valid_until,
        sourceAuthority: r.source_authority,
      }));

      const lexMemRanks = new Map(lexMem.map((r) => [r.id, r.rank]));
      let merged = fuseRRF(ftsItems, vecItems, { k: k * 2, wFts, wVec });
      merged = applyLexicalBoost(merged, lexMemRanks);
      merged = applyQualityBoost(merged);
      merged = applyEntityBoost(merged, graphBoosts);
      if (pinnedFirst) merged = applyPinnedFirst(merged);
      merged = applyRecencyDecay(merged, halfLife);
      if (mmrLambda < 1) merged = applyMmr(merged, mmrLambda, k * 2);
      merged = applyMinScore(merged, body.min_score);
      out.memories = merged.slice(0, k);
      searchDuration.observe({ ...metricLabels, stage: "memory" }, (performance.now() - tMemory) / 1000);
    }

    if (includeDocs) {
      const tDocuments = performance.now();
      const projId = body.project_id ?? null;
      const maxAge = body.max_age_days;

      type ChunkFtsRow = {
        chunk_id: string;
        document_id: string;
        filename: string;
        content: string;
        rank: number;
        chunk_index: number;
        created_at: string;
        snippet: string;
      };
      const ftsChunks = await tx<ChunkFtsRow[]>`
        SELECT c.id::text AS chunk_id, c.document_id::text, d.filename, c.content,
               ts_rank(to_tsvector('simple', c.content), plainto_tsquery('simple', ${ftsQuery})) AS rank,
               c.chunk_index, d.created_at::text,
               ts_headline('simple', c.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet
        FROM document_chunks c
        JOIN documents d ON d.id = c.document_id
        WHERE d.deleted_at IS NULL AND d.workspace_id = ${scope.workspaceId}
          AND to_tsvector('simple', c.content) @@ plainto_tsquery('simple', ${ftsQuery})
          ${maxAge !== undefined ? tx`AND d.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
        ORDER BY rank DESC LIMIT ${k * 3}
      `;

      const lexChunks = lexicalTerms.length > 0 ? await tx<ChunkFtsRow[]>`
        SELECT c.id::text AS chunk_id, c.document_id::text, d.filename, c.content,
               (
                 SELECT count(*)::real
                 FROM unnest(${lexicalTerms}::text[]) AS t(term)
                 WHERE c.content ILIKE '%' || t.term || '%'
               ) AS rank,
               c.chunk_index, d.created_at::text,
               left(c.content, 500) AS snippet
        FROM document_chunks c
        JOIN documents d ON d.id = c.document_id
        WHERE d.deleted_at IS NULL AND d.workspace_id = ${scope.workspaceId}
          AND EXISTS (
            SELECT 1 FROM unnest(${lexicalTerms}::text[]) AS t(term)
            WHERE c.content ILIKE '%' || t.term || '%'
          )
          ${maxAge !== undefined ? tx`AND d.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
        ORDER BY rank DESC, d.created_at DESC LIMIT ${k * 3}
      ` : [];

      type ChunkVecRow = ChunkFtsRow & { sim: number; emb_small: number[] | null };
      let vecChunks: ChunkVecRow[] = [];
      if (vec) {
        const probe = Math.max(k * 8, 64);
        let usedQdrant = false;
        if (config.vectorBackend === "qdrant") {
          try {
            const cand = await searchQdrant("chunk", vec, probe, {
              workspace_id: scope.workspaceId,
              project_id: projId,
            });
            if (cand.length > 0) {
              const ids = cand.map((c) => c.id);
              vecChunks = await tx<ChunkVecRow[]>`
                SELECT c.id::text AS chunk_id, c.document_id::text, d.filename, c.content,
                       0::real AS rank, c.chunk_index, d.created_at::text,
                       ts_headline('simple', c.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet,
                       1 - (e.embedding <=> ${vectorLiteral(vec)}::vector) AS sim,
                       e.embedding_small::real[] AS emb_small
                FROM document_chunks c
                JOIN document_chunk_embeddings e ON e.chunk_id = c.id
                JOIN documents d ON d.id = c.document_id
                WHERE c.id = ANY(${ids}::uuid[])
                  AND d.deleted_at IS NULL AND d.workspace_id = ${scope.workspaceId}
                  ${maxAge !== undefined ? tx`AND d.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
                ORDER BY e.embedding <=> ${vectorLiteral(vec)}::vector
                LIMIT ${k * 3}
              `;
            }
            usedQdrant = vecChunks.length > 0 || config.vectorFallback !== "postgres";
            if (!usedQdrant) vectorFallback.inc({ from: "qdrant", to: "postgres", reason: "empty" });
          } catch (e) {
            if (config.vectorFallback !== "postgres") throw e;
            console.warn(`[search] qdrant chunk recall failed, falling back to pgvector: ${(e as Error).message}`);
          }
        }
        if (!usedQdrant) {
          const tVec = performance.now();
          vecChunks = await tx<ChunkVecRow[]>`
            WITH cand AS (
              SELECT c.id AS chunk_id
              FROM document_chunks c
              JOIN document_chunk_embeddings e ON e.chunk_id = c.id
              JOIN documents d ON d.id = c.document_id
              WHERE d.deleted_at IS NULL AND d.workspace_id = ${scope.workspaceId} AND e.embedding_small IS NOT NULL
                ${maxAge !== undefined ? tx`AND d.created_at >= now() - (${maxAge} || ' days')::interval` : tx``}
              ORDER BY e.embedding_small <=> matryoshka_1024(${vectorLiteral(vec)}::vector)
              LIMIT ${probe}
            )
            SELECT c.id::text AS chunk_id, c.document_id::text, d.filename, c.content,
                   0::real AS rank, c.chunk_index, d.created_at::text,
                   ts_headline('simple', c.content, plainto_tsquery('simple', ${ftsQuery}), ${HEADLINE_OPTS}) AS snippet,
                   1 - (e.embedding <=> ${vectorLiteral(vec)}::vector) AS sim,
                   e.embedding_small::real[] AS emb_small
            FROM cand x
            JOIN document_chunks c ON c.id = x.chunk_id
            JOIN document_chunk_embeddings e ON e.chunk_id = c.id
            JOIN documents d ON d.id = c.document_id
            ORDER BY e.embedding <=> ${vectorLiteral(vec)}::vector
            LIMIT ${k * 3}
          `;
          vectorSearchDuration.observe({ backend: "postgres", kind: "chunk" }, (performance.now() - tVec) / 1000);
          vectorSearchResults.inc({ backend: "postgres", kind: "chunk" }, vecChunks.length);
        }
      }

      const ftsItems: RankedItem[] = dedupeRows([...lexChunks, ...ftsChunks].map((r) => ({ id: r.chunk_id, row: r }))).map(({ row: r }) => ({
        kind: "chunk" as const,
        id: r.chunk_id,
        content: r.content,
        score: 0,
        ftsRank: r.rank,
        document_id: r.document_id,
        filename: r.filename,
        chunk_index: r.chunk_index,
        created_at: r.created_at,
        snippet: r.snippet,
      }));
      const vecItems: RankedItem[] = vecChunks.map((r) => ({
        kind: "chunk" as const,
        id: r.chunk_id,
        content: r.content,
        score: 0,
        vecSim: r.sim,
        document_id: r.document_id,
        filename: r.filename,
        chunk_index: r.chunk_index,
        created_at: r.created_at,
        snippet: r.snippet,
        embeddingSmall: r.emb_small ?? undefined,
      }));

      const lexChunkRanks = new Map(lexChunks.map((r) => [r.chunk_id, r.rank]));
      let merged = fuseRRF(ftsItems, vecItems, { k: k * 2, wFts, wVec });
      merged = applyLexicalBoost(merged, lexChunkRanks);
      merged = applyRecencyDecay(merged, halfLife);
      if (mmrLambda < 1) merged = applyMmr(merged, mmrLambda, k * 2);
      merged = applyMinScore(merged, body.min_score);
      out.chunks = merged.slice(0, k);
      searchDuration.observe({ ...metricLabels, stage: "documents" }, (performance.now() - tDocuments) / 1000);
    }

    return out;
  });
}
