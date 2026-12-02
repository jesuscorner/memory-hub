// src/jobs/cluster-topics.ts
// Hierarchical communities over fact embeddings + low-degree entity co-mentions.
// Facets (source_type / collection / who) are discovered from metadata, not enums.
// Topics, labels and dossiers are workspace-visible (GET /topics, /context/pack),
// so only workspace and public memories are clustered; private and shared
// memories never feed derived data.
import { sql } from "../db.ts";
import { generate } from "../ollama.ts";
import { env } from "../db.ts";

const KNN_K = 8;
const SIM_MIN = 0.72;
const MIN_CLUSTER = 3;
const MAX_FACTS = 1500;
const MAX_LEAF = 40;
const MAX_SYNTHESIZE = 250;
const LABEL_WITH_LLM = false; // heuristic labels; LLM dossiers come from synthesize_cluster

interface FactRow {
  id: string;
  workspace_id: string;
  tenant_id: string;
  who: string | null;
  source_id: string | null;
  source_type: string | null;
  valid_from: string | null;
  collection: string | null;
}

function find(parent: Map<string, string>, x: string): string {
  let cur = x;
  while (parent.get(cur) !== cur) {
    const p = parent.get(cur)!;
    parent.set(cur, parent.get(p) ?? p);
    cur = parent.get(cur)!;
  }
  return cur;
}

function union(parent: Map<string, string>, rank: Map<string, number>, a: string, b: string) {
  const ra = find(parent, a);
  const rb = find(parent, b);
  if (ra === rb) return;
  const da = rank.get(ra) ?? 0;
  const db = rank.get(rb) ?? 0;
  if (da < db) parent.set(ra, rb);
  else if (da > db) parent.set(rb, ra);
  else {
    parent.set(rb, ra);
    rank.set(ra, da + 1);
  }
}

function components(ids: string[], edges: Array<{ src: string; dst: string }>): string[][] {
  const parent = new Map<string, string>();
  const rank = new Map<string, number>();
  const idSet = new Set(ids);
  for (const id of ids) {
    parent.set(id, id);
    rank.set(id, 0);
  }
  for (const e of edges) {
    if (idSet.has(e.src) && idSet.has(e.dst)) union(parent, rank, e.src, e.dst);
  }
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const root = find(parent, id);
    const arr = groups.get(root) ?? [];
    arr.push(id);
    groups.set(root, arr);
  }
  return [...groups.values()].filter((g) => g.length >= MIN_CLUSTER);
}

async function pairwiseEdges(ids: string[], simMin: number): Promise<Array<{ src: string; dst: string }>> {
  if (ids.length < 2) return [];
  const rows = await sql<Array<{ src: string; dst: string }>>`
    SELECT a.memory_id::text AS src, b.memory_id::text AS dst
    FROM memory_embeddings a
    JOIN memory_embeddings b
      ON a.memory_id < b.memory_id
     AND (1 - (a.embedding_small <=> b.embedding_small)) >= ${simMin}
    WHERE a.memory_id = ANY(${ids}::uuid[])
      AND b.memory_id = ANY(${ids}::uuid[])
      AND a.embedding_small IS NOT NULL
      AND b.embedding_small IS NOT NULL
  `;
  return rows;
}

async function bisect(ids: string[]): Promise<string[][]> {
  const seeds = await sql<Array<{ a: string; b: string }>>`
    SELECT a.memory_id::text AS a, b.memory_id::text AS b
    FROM memory_embeddings a
    JOIN memory_embeddings b ON a.memory_id < b.memory_id
    WHERE a.memory_id = ANY(${ids}::uuid[])
      AND b.memory_id = ANY(${ids}::uuid[])
      AND a.embedding_small IS NOT NULL
      AND b.embedding_small IS NOT NULL
    ORDER BY a.embedding_small <=> b.embedding_small DESC
    LIMIT 1
  `;
  if (!seeds[0]) {
    const mid = Math.ceil(ids.length / 2);
    return [ids.slice(0, mid), ids.slice(mid)].filter((g) => g.length >= MIN_CLUSTER);
  }
  const assigned = await sql<Array<{ id: string; side: number }>>`
    SELECT e.memory_id::text AS id,
           CASE WHEN (e.embedding_small <=> s.a) <= (e.embedding_small <=> s.b) THEN 0 ELSE 1 END AS side
    FROM memory_embeddings e
    CROSS JOIN (
      SELECT a.embedding_small AS a, b.embedding_small AS b
      FROM memory_embeddings a, memory_embeddings b
      WHERE a.memory_id = ${seeds[0].a}::uuid AND b.memory_id = ${seeds[0].b}::uuid
    ) s
    WHERE e.memory_id = ANY(${ids}::uuid[]) AND e.embedding_small IS NOT NULL
  `;
  const left: string[] = [];
  const right: string[] = [];
  for (const r of assigned) (r.side === 0 ? left : right).push(r.id);
  return [left, right].filter((g) => g.length >= MIN_CLUSTER);
}

async function splitToLeaves(ids: string[], simMin: number, depth: number): Promise<string[][]> {
  if (ids.length <= MAX_LEAF) return [ids];
  if (depth > 6) return [ids.slice(0, MAX_LEAF)];

  // Pairwise similarity is O(n^2) in SQL — only safe for small groups.
  let parts: string[][] = [];
  if (ids.length <= 80) {
    parts = components(ids, await pairwiseEdges(ids, simMin));
    const giant = parts.some((p) => p.length === ids.length);
    if (giant || parts.length <= 1) {
      parts = components(ids, await pairwiseEdges(ids, Math.min(simMin + 0.04, 0.94)));
    }
  }
  if (parts.length <= 1 || parts.some((p) => p.length === ids.length)) {
    parts = await bisect(ids);
  }
  if (parts.length <= 1) return [ids.slice(0, MAX_LEAF)];

  const leaves: string[][] = [];
  for (const p of parts) {
    if (p.length > MAX_LEAF) leaves.push(...(await splitToLeaves(p, Math.min(simMin + 0.03, 0.94), depth + 1)));
    else if (p.length >= MIN_CLUSTER) leaves.push(p);
  }
  return leaves.length ? leaves : [ids.slice(0, MAX_LEAF)];
}

async function labelCluster(snippets: string[], entityNames: string[]): Promise<string> {
  const fallback = entityNames.slice(0, 2).join(" / ") || snippets[0]?.slice(0, 48) || "untitled topic";
  if (!LABEL_WITH_LLM) return fallback;
  const sample = snippets.slice(0, 6).join("\n- ").slice(0, 900);
  const hint = entityNames.slice(0, 4).join(", ");
  try {
    const raw = await generate(
      env.extractorModel,
      `Entities: ${hint || "(none)"}\nFacts:\n- ${sample}`,
      {
        format: "json",
        temperature: 0.2,
        max_tokens: 80,
        system:
          'Return JSON {"label":"3-7 word topic title"}. Same language as the facts. Do not list entity names as the title.',
      },
    );
    const parsed = JSON.parse(raw) as { label?: string };
    const label = (parsed.label ?? "").trim().replace(/^["']|["']$/g, "");
    if (label.length >= 3 && label.length <= 80 && !["topic", "tema"].includes(label.toLowerCase())) return label;
  } catch {
    // fall through
  }
  return fallback;
}

function topCounts(values: Array<string | null>, limit = 8): Record<string, number> {
  const map = new Map<string, number>();
  for (const v of values) {
    const key = (v ?? "").trim();
    if (!key) continue;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

async function persistCluster(opts: {
  tenantId: string;
  workspaceId: string;
  memberIds: string[];
  facts: FactRow[];
  parentId: string | null;
  level: number;
  label: string;
  summary: string;
  facets: Record<string, Record<string, number>>;
}): Promise<string> {
  const created = await sql<Array<{ id: string }>>`
    INSERT INTO topic_clusters (
      tenant_id, workspace_id, label, summary, member_count, parent_id, level, facets
    )
    VALUES (
      ${opts.tenantId}, ${opts.workspaceId}, ${opts.label}, ${opts.summary},
      ${opts.memberIds.length},       ${opts.parentId}, ${opts.level},
      ${sql.json(opts.facets)}
    )
    RETURNING id::text
  `;
  const clusterId = created[0].id;
  const coreN = Math.max(MIN_CLUSTER, Math.ceil(opts.memberIds.length * 0.7));
  const weights = opts.memberIds.map((_, i) => 1 - i / Math.max(opts.memberIds.length, 1));
  const roles = opts.memberIds.map((_, i) => (i < coreN ? "core" : "peripheral"));
  await sql`
    INSERT INTO topic_cluster_members (cluster_id, memory_id, weight, role)
    SELECT ${clusterId}::uuid, x.id, x.weight, x.role
    FROM unnest(${opts.memberIds}::uuid[], ${weights}::float8[], ${roles}::text[])
      AS x(id, weight, role)
  `;

  const srcAgg = new Map<string, { who: string; source_type: string; source_id: string; published_at: string | null; n: number }>();
  const byId = new Map(opts.facts.map((f) => [f.id, f]));
  for (const mid of opts.memberIds) {
    const f = byId.get(mid);
    if (!f) continue;
    const who = f.who ?? "";
    const st = f.source_type ?? "";
    const sid = f.source_id ?? "";
    const key = `${st}|${sid}|${who}`;
    const cur = srcAgg.get(key);
    if (cur) cur.n += 1;
    else srcAgg.set(key, { who, source_type: st, source_id: sid, published_at: f.valid_from, n: 1 });
  }
  for (const s of srcAgg.values()) {
    await sql`
      INSERT INTO topic_cluster_sources (cluster_id, source_type, source_id, who, published_at, member_count)
      VALUES (${clusterId}::uuid, ${s.source_type}, ${s.source_id}, ${s.who}, ${s.published_at}::timestamptz, ${s.n})
    `;
  }

  const centroid = await sql<Array<{ c: string | null }>>`
    SELECT avg(e.embedding_small)::text AS c
    FROM topic_cluster_members m
    JOIN memory_embeddings e ON e.memory_id = m.memory_id
    WHERE m.cluster_id = ${clusterId}::uuid AND m.role = 'core'
  `;
  await sql`
    UPDATE topic_clusters
    SET centroid = ${centroid[0]?.c}::halfvec(1024),
        source_count = ${srcAgg.size}
    WHERE id = ${clusterId}::uuid
  `;
  return clusterId;
}

/**
 * True when some eligible facts of the workspace have no embedding yet, so the
 * embedded subset is partial and must not be used to delete existing clusters.
 */
async function embeddingsPending(workspaceId: string, embeddedSeen: number): Promise<boolean> {
  const [row] = await sql<Array<{ eligible: number; missing: number }>>`
    SELECT count(*)::int AS eligible,
           count(*) FILTER (WHERE e.memory_id IS NULL)::int AS missing
    FROM memories m
    LEFT JOIN memory_embeddings e ON e.memory_id = m.id
    WHERE m.workspace_id = ${workspaceId}
      AND m.status = 'active'
      AND m.type = 'fact'
      AND m.scope IN ('workspace','public')
  `;
  const missing = row?.missing ?? 0;
  if (missing > 0) {
    console.log(`[cluster-topics] ws=${workspaceId} ${missing} eligible facts lack embeddings (embedded seen=${embeddedSeen}); keeping existing clusters`);
    return true;
  }
  return false;
}

export async function clusterTopics(
  _tx: unknown,
  payload: { workspace_id?: string } = {},
): Promise<void> {
  // Drop clusters the scope rule would not build (private/shared or deleted
  // members, sql/034) before anything else.
  const reconciled = await sql`SELECT * FROM derived_data_reconcile(${payload.workspace_id ?? null})`;
  console.log(`[cluster-topics] reconcile ${JSON.stringify(reconciled)}`);

  // Workspaces with enough eligible facts, plus every workspace that still has
  // clusters: when its eligible facts fall below the threshold its old
  // clusters must go, not linger.
  const workspaces = payload.workspace_id
    ? await sql<Array<{ workspace_id: string; tenant_id: string }>>`
        SELECT id AS workspace_id, tenant_id FROM workspaces WHERE id = ${payload.workspace_id}
      `
    : await sql<Array<{ workspace_id: string; tenant_id: string }>>`
        SELECT workspace_id, min(tenant_id) AS tenant_id FROM (
          SELECT workspace_id, tenant_id FROM (
            SELECT workspace_id, min(tenant_id) AS tenant_id, count(*) AS n
            FROM memories WHERE status = 'active' AND type = 'fact'
              AND scope IN ('workspace','public')
            GROUP BY workspace_id
          ) t WHERE n >= ${MIN_CLUSTER}
          UNION
          SELECT DISTINCT workspace_id, tenant_id FROM topic_clusters
        ) w
        GROUP BY workspace_id
      `;

  for (const ws of workspaces) {
    const facts = await sql<FactRow[]>`
      WITH ranked AS (
        SELECT m.id::text, m.workspace_id, m.tenant_id,
               m.who, m.source_id, m.source_type, m.valid_from::text,
               d.collection,
               row_number() OVER (
                 PARTITION BY coalesce(m.source_type, 'unknown')
                 ORDER BY m.importance DESC NULLS LAST, m.created_at DESC
               ) AS rn
        FROM memories m
        JOIN memory_embeddings e ON e.memory_id = m.id
        LEFT JOIN LATERAL (
          SELECT NULLIF(doc.metadata->>'collection', '') AS collection
          FROM document_facts df
          JOIN documents doc ON doc.id = df.document_id
          WHERE df.memory_id = m.id
          LIMIT 1
        ) d ON true
        WHERE m.workspace_id = ${ws.workspace_id}
          AND m.status = 'active'
          AND m.type = 'fact'
          AND m.scope IN ('workspace','public')
      )
      SELECT id, workspace_id, tenant_id, who, source_id, source_type, valid_from, collection
      FROM ranked
      WHERE rn <= 400
      ORDER BY rn, source_type
      LIMIT ${MAX_FACTS}
    `;
    if (facts.length < MIN_CLUSTER) {
      // Only wipe when the workspace truly has too few eligible facts. Facts
      // without an embedding yet (lag or outage) must not erase valid clusters.
      if (!(await embeddingsPending(ws.workspace_id, facts.length))) {
        await sql`DELETE FROM topic_clusters WHERE workspace_id = ${ws.workspace_id}`;
      }
      continue;
    }
    console.log(`[cluster-topics] ws=${ws.workspace_id} loading graph for facts=${facts.length}`);

    const ids = facts.map((f) => f.id);
    const idSet = new Set(ids);

    const knn = await sql<Array<{ src: string; dst: string }>>`
      SELECT a.memory_id::text AS src, b.nn_id::text AS dst
      FROM memory_embeddings a
      JOIN LATERAL (
        SELECT e.memory_id AS nn_id,
               (1 - (e.embedding_small <=> a.embedding_small))::float AS sim
        FROM memory_embeddings e
        WHERE e.memory_id = ANY(${ids}::uuid[])
          AND e.memory_id <> a.memory_id
          AND e.embedding_small IS NOT NULL
        ORDER BY e.embedding_small <=> a.embedding_small
        LIMIT ${KNN_K}
      ) b ON true
      WHERE a.memory_id = ANY(${ids}::uuid[])
        AND a.embedding_small IS NOT NULL
        AND b.sim >= ${SIM_MIN}
    `;
    console.log(`[cluster-topics] knn edges=${knn.length}`);

    const co = await sql<Array<{ a: string; b: string }>>`
      SELECT em1.source_id::text AS a, em2.source_id::text AS b
      FROM entity_mentions em1
      JOIN entity_mentions em2
        ON em1.entity_id = em2.entity_id
       AND em1.source_id < em2.source_id
      JOIN (
        SELECT entity_id FROM entity_mentions
        WHERE source_type = 'memory' AND source_id = ANY(${ids}::uuid[])
        GROUP BY entity_id
        HAVING count(*) BETWEEN 2 AND 24
      ) freq ON freq.entity_id = em1.entity_id
      WHERE em1.source_type = 'memory'
        AND em2.source_type = 'memory'
        AND em1.source_id = ANY(${ids}::uuid[])
        AND em2.source_id = ANY(${ids}::uuid[])
    `;
    console.log(`[cluster-topics] co-mention edges=${co.length}`);

    const edges = [
      ...knn.filter((e) => idSet.has(e.src) && idSet.has(e.dst)),
      ...co.map((e) => ({ src: e.a, dst: e.b })),
    ];
    const coarse = components(ids, edges);
    if (coarse.length === 0) {
      if (!(await embeddingsPending(ws.workspace_id, facts.length))) {
        await sql`DELETE FROM topic_clusters WHERE workspace_id = ${ws.workspace_id}`;
      }
      continue;
    }
    console.log(`[cluster-topics] coarse components=${coarse.length} (max=${Math.max(...coarse.map((c) => c.length))})`);

    await sql`DELETE FROM topic_clusters WHERE workspace_id = ${ws.workspace_id}`;
    console.log(`[cluster-topics] wiped prior clusters; persisting...`);
    let synthesized = 0;
    let leafCount = 0;
    let parentCount = 0;

    for (const memberIds of coarse.sort((a, b) => b.length - a.length)) {
      const leaves = memberIds.length > MAX_LEAF ? await splitToLeaves(memberIds, 0.82, 0) : [memberIds];
      const needsParent = leaves.length > 1;

      const annotate = async (group: string[]) => {
        const subset = facts.filter((f) => group.includes(f.id));
        const entityRows = await sql<Array<{ name: string }>>`
          SELECT e.canonical_name AS name
          FROM entity_mentions em
          JOIN entities e ON e.id = em.entity_id
          WHERE em.source_type = 'memory' AND em.source_id = ANY(${group}::uuid[])
          GROUP BY e.canonical_name
          ORDER BY count(*) DESC
          LIMIT 6
        `;
        const snippets = await sql<Array<{ content: string }>>`
          SELECT left(content, 180) AS content FROM memories
          WHERE id = ANY(${group.slice(0, 8)}::uuid[])
            AND scope IN ('workspace','public')
        `;
        const entityNames = entityRows.map((r) => r.name);
        const label = await labelCluster(snippets.map((s) => s.content), entityNames);
        const facets = {
          source_type: topCounts(subset.map((f) => f.source_type)),
          collection: topCounts(subset.map((f) => f.collection)),
          who: topCounts(subset.map((f) => f.who)),
        };
        return { label, summary: entityNames.slice(0, 4).join(", "), facets };
      };

      let parentId: string | null = null;
      if (needsParent) {
        const meta = await annotate(memberIds);
        parentId = await persistCluster({
          tenantId: ws.tenant_id,
          workspaceId: ws.workspace_id,
          memberIds,
          facts,
          parentId: null,
          level: 1,
          label: meta.label,
          summary: meta.summary,
          facets: meta.facets,
        });
        parentCount += 1;
      }

      for (const leaf of leaves) {
        const meta = await annotate(leaf);
        const clusterId = await persistCluster({
          tenantId: ws.tenant_id,
          workspaceId: ws.workspace_id,
          memberIds: leaf,
          facts,
          parentId,
          level: 0,
          label: meta.label,
          summary: meta.summary,
          facets: meta.facets,
        });
        leafCount += 1;
        if (synthesized < MAX_SYNTHESIZE) {
          await sql`
            INSERT INTO ingestion_jobs (kind, payload)
            VALUES ('synthesize_cluster'::job_kind, ${sql.json({ cluster_id: clusterId })})
          `;
          synthesized += 1;
        }
      }
    }

    console.log(
      `[cluster-topics] ws=${ws.workspace_id} facts=${facts.length} coarse=${coarse.length} parents=${parentCount} leaves=${leafCount}`,
    );
  }
}
