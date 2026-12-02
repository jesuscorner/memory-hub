// src/api/topics.ts — topic clusters as first-class second-brain objects
import { withScope, type Scope } from "../db.ts";
import { embed, vectorLiteral } from "../embed.ts";

function sliceEmbeddingSmall(vector: number[]): number[] {
  return vector.slice(0, 1024);
}

function unwrapSynthesis(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function withSynthesis<T extends { synthesis?: unknown }>(row: T): T {
  return { ...row, synthesis: unwrapSynthesis(row.synthesis) };
}

export async function listTopics(
  scope: Scope,
  q: { limit?: number; offset?: number; query?: string; leaves?: boolean },
) {
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 100);
  const offset = Math.max(q.offset ?? 0, 0);
  const query = (q.query ?? "").trim();
  const leavesOnly = q.leaves !== false;
  const rows = await withScope(scope, async (tx) => {
    if (query) {
      return tx`
        SELECT id::text, label, summary, member_count, source_count,
               last_built_at, last_synthesized_at, synthesis,
               parent_id::text, level, facets
        FROM topic_clusters
        WHERE workspace_id = ${scope.workspaceId}
          AND (${!leavesOnly} OR level = 0)
          AND (
            label ILIKE ${"%" + query + "%"}
            OR summary ILIKE ${"%" + query + "%"}
            OR facets::text ILIKE ${"%" + query + "%"}
          )
        ORDER BY member_count DESC, last_built_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
    }
    return tx`
      SELECT id::text, label, summary, member_count, source_count,
             last_built_at, last_synthesized_at, synthesis,
             parent_id::text, level, facets
      FROM topic_clusters
      WHERE workspace_id = ${scope.workspaceId}
        AND (${!leavesOnly} OR level = 0)
      ORDER BY member_count DESC, last_built_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  });
  return { status: 200, body: { topics: (rows as Array<{ synthesis?: unknown }>).map(withSynthesis), limit, offset } };
}

export async function getTopic(scope: Scope, id: string) {
  const row = await withScope(scope, async (tx) => {
    const clusters = await tx`
      SELECT id::text, label, summary, member_count, source_count,
             last_built_at, last_synthesized_at, synthesis,
             parent_id::text, level, facets
      FROM topic_clusters
      WHERE id = ${id}::uuid AND workspace_id = ${scope.workspaceId}
    `;
    if (!clusters[0]) return null;
    const members = await tx`
      SELECT m.id::text, m.content, m.who, m.valid_from, m.source_id, m.source_type,
             t.weight, t.role
      FROM topic_cluster_members t
      JOIN memories m ON m.id = t.memory_id
      WHERE t.cluster_id = ${id}::uuid AND m.status = 'active'
      ORDER BY t.weight DESC
      LIMIT 50
    `;
    const sources = await tx`
      SELECT source_type, source_id, who, published_at, member_count
      FROM topic_cluster_sources
      WHERE cluster_id = ${id}::uuid
      ORDER BY published_at DESC NULLS LAST, member_count DESC
    `;
    const children = await tx`
      SELECT id::text, label, member_count, level
      FROM topic_clusters
      WHERE parent_id = ${id}::uuid
      ORDER BY member_count DESC
    `;
    return { ...clusters[0], members, sources, children };
  });
  if (!row) return { status: 404, body: { error: "topic not found" } };
  return { status: 200, body: withSynthesis(row as { synthesis?: unknown }) };
}

export async function searchTopics(
  scope: Scope,
  body: { query: string; k?: number; facets?: Record<string, string>; leaves?: boolean },
) {
  const query = (body.query ?? "").trim();
  if (!query) return { status: 400, body: { error: "query is required" } };
  const k = Math.min(Math.max(body.k ?? 8, 1), 30);
  const vector = await embed(query);
  const small = vector ? sliceEmbeddingSmall(vector) : null;
  const like = "%" + query + "%";
  const tokens = query
    .split(/[\s/|,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
  const primaryToken =
    [...tokens].sort((a, b) => b.length - a.length)[0] ?? query;
  const tokenLike = `%${primaryToken}%`;
  const leavesOnly = body.leaves !== false;
  const requiredFacets = body.facets ?? {};
  const wantsNews =
    /\b(news|digest|noticias|telegram|twitter|whatsapp|email)\b/i.test(query);

  const rows = await withScope(scope, async (tx) => {
    if (small) {
      return tx`
        WITH hits AS (
          SELECT tcm.cluster_id, count(*)::int AS n,
                 count(*) FILTER (
                   WHERE m.source_type IN ('agent_channels','news')
                 )::int AS news_n
          FROM topic_cluster_members tcm
          JOIN memories m ON m.id = tcm.memory_id
          WHERE m.workspace_id = ${scope.workspaceId}
            AND m.status = 'active'
            AND (
              to_tsvector('simple', coalesce(m.normalized_content, m.content))
                @@ plainto_tsquery('simple', ${query})
              OR m.content ILIKE ${like}
              OR m.content ILIKE ${tokenLike}
            )
          GROUP BY tcm.cluster_id
        )
        SELECT c.id::text, c.label, c.summary, c.member_count, c.source_count,
               c.last_built_at, c.last_synthesized_at, c.synthesis,
               c.parent_id::text, c.level, c.facets,
               (
                 COALESCE(1 - (c.centroid <=> ${vectorLiteral(small)}::halfvec(1024)), 0) * 0.35
                 + CASE WHEN c.label ILIKE ${like} OR COALESCE(c.summary,'') ILIKE ${like}
                        THEN 0.28
                        WHEN c.label ILIKE ${tokenLike} OR COALESCE(c.summary,'') ILIKE ${tokenLike}
                        THEN 0.16 ELSE 0 END
                 + COALESCE(ln(1 + h.n) * 0.30, 0)
                 + CASE WHEN c.facets::text ILIKE ${like} OR c.facets::text ILIKE ${tokenLike} THEN 0.12 ELSE 0 END
                 + CASE WHEN c.synthesis IS NOT NULL THEN 0.08 ELSE 0 END
                 + CASE WHEN ${wantsNews} THEN 0
                        WHEN COALESCE(h.news_n, 0) > 0 AND COALESCE(h.n, 0) > 0
                          AND h.news_n >= h.n THEN -0.25
                        WHEN c.label ILIKE '%Daily digest%' OR c.label ILIKE '%[Daily digest%'
                          THEN -0.20
                        ELSE 0 END
               )::float AS score,
               COALESCE(1 - (c.centroid <=> ${vectorLiteral(small)}::halfvec(1024)), 0)::float AS centroid_sim,
               COALESCE(h.n, 0)::int AS hit_n
        FROM topic_clusters c
        LEFT JOIN hits h ON h.cluster_id = c.id
        WHERE c.workspace_id = ${scope.workspaceId}
          AND (${!leavesOnly} OR c.level = 0)
          AND (
            h.n IS NOT NULL
            OR c.label ILIKE ${like} OR c.label ILIKE ${tokenLike}
            OR COALESCE(c.summary,'') ILIKE ${like} OR COALESCE(c.summary,'') ILIKE ${tokenLike}
            OR c.facets::text ILIKE ${like} OR c.facets::text ILIKE ${tokenLike}
            OR (c.centroid IS NOT NULL AND (1 - (c.centroid <=> ${vectorLiteral(small)}::halfvec(1024))) >= 0.50)
          )
        ORDER BY score DESC NULLS LAST, c.member_count DESC
        LIMIT ${Math.min(k * 3, 40)}
      `;
    }
    return tx`
      SELECT id::text, label, summary, member_count, source_count,
             last_built_at, last_synthesized_at, synthesis,
             parent_id::text, level, facets,
             (
               CASE WHEN label ILIKE ${like} OR COALESCE(summary,'') ILIKE ${like} THEN 0.7
                    WHEN label ILIKE ${tokenLike} OR COALESCE(summary,'') ILIKE ${tokenLike} THEN 0.45
                    ELSE 0.2 END
               + CASE WHEN synthesis IS NOT NULL THEN 0.08 ELSE 0 END
             )::float AS score,
             0.0::float AS centroid_sim,
             0::int AS hit_n
      FROM topic_clusters
      WHERE workspace_id = ${scope.workspaceId}
        AND (${!leavesOnly} OR level = 0)
        AND (
          label ILIKE ${like} OR COALESCE(summary,'') ILIKE ${like} OR facets::text ILIKE ${like}
          OR label ILIKE ${tokenLike} OR COALESCE(summary,'') ILIKE ${tokenLike}
        )
      ORDER BY score DESC, member_count DESC
      LIMIT ${Math.min(k * 3, 40)}
    `;
  });

  let topics = (
    rows as Array<{
      synthesis?: unknown;
      facets?: Record<string, Record<string, number>>;
      score?: number;
      centroid_sim?: number;
      hit_n?: number;
      label?: string;
    }>
  ).map(withSynthesis);

  const ranked = [...topics];
  // Prefer text/facet hits; demote weak centroid-only and unrelated digests.
  const filtered = ranked.filter((t) => {
    const score = t.score ?? 0;
    const hitN = t.hit_n ?? 0;
    const sim = t.centroid_sim ?? 0;
    if (score < 0.12) return false;
    if (!wantsNews && typeof t.label === "string" && /daily digest/i.test(t.label) && hitN === 0 && sim < 0.6) {
      return false;
    }
    if (hitN === 0 && sim > 0 && sim < 0.52) return false;
    return true;
  });
  topics = filtered.length > 0 ? filtered : ranked.filter((t) => (t.score ?? 0) >= 0.08).slice(0, k);

  if (Object.keys(requiredFacets).length > 0) {
    const facetHits = topics.filter((t) => {
      const facets = (t.facets ?? {}) as Record<string, Record<string, number> | string[] | null>;
      return Object.entries(requiredFacets).every(([fk, v]) => {
        const bucket = facets[fk];
        if (!bucket) return false;
        if (Array.isArray(bucket)) return bucket.includes(v);
        if (typeof bucket === "object") return v in bucket;
        return false;
      });
    });
    // Soft filter: prefer facet matches, but fall back if none.
    if (facetHits.length > 0) topics = facetHits;
  }
  return { status: 200, body: { query, topics: topics.slice(0, k) } };
}

export async function contrastTopic(scope: Scope, id: string) {
  const exists = await withScope(scope, async (tx) => {
    const rows = await tx<{ id: string }[]>`
      SELECT id::text FROM topic_clusters
      WHERE id = ${id}::uuid AND workspace_id = ${scope.workspaceId}
    `;
    if (!rows[0]) return false;
    await tx`
      INSERT INTO ingestion_jobs (kind, payload)
      VALUES ('synthesize_cluster'::job_kind, ${tx.json({ cluster_id: id })})
    `;
    return true;
  });
  if (!exists) return { status: 404, body: { error: "topic not found" } };
  const current = await getTopic(scope, id);
  return { status: 202, body: { queued: true, topic: current.body } };
}
