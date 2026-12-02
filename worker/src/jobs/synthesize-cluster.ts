// src/jobs/synthesize-cluster.ts
// Curated topic dossier: consensus, disputed, outdated, sources.
// Dossiers are workspace-visible, so only workspace/public members are read.
import { sql, env } from "../db.ts";
import { generate } from "../ollama.ts";

const SYSTEM = `You are a knowledge curator. You receive facts from SEVERAL sources about the same topic.
Return ONLY JSON:
{
  "summary": "2-4 sentences on the state of the topic",
  "consensus": [{"claim": "agreed fact", "source_count": 2, "who": ["author1"]}],
  "disputed": [{"claim_a": "...", "who_a": "author", "date_a": "YYYY-MM-DD", "claim_b": "...", "who_b": "author", "date_b": "YYYY-MM-DD", "reason": "what they disagree on"}],
  "outdated": [{"claim": "...", "who": "author", "date": "YYYY-MM-DD", "superseded_by": "more recent fact"}],
  "sources": [{"who": "author", "date": "YYYY-MM-DD", "n": 3}]
}
Rules:
- Do not invent sources or dates. Use only those given in the input.
- consensus = the same fact in >=2 different sources (different who/source).
- disputed = a real contradiction about the same subject, not mere differences of emphasis.
- If there is no contradiction, disputed and outdated are [].`;

interface Synthesis {
  summary?: string;
  consensus?: Array<{ claim: string; source_count?: number; who?: string[] }>;
  disputed?: Array<{
    claim_a: string;
    who_a?: string;
    date_a?: string;
    claim_b: string;
    who_b?: string;
    date_b?: string;
    reason?: string;
  }>;
  outdated?: Array<{ claim: string; who?: string; date?: string; superseded_by?: string }>;
  sources?: Array<{ who: string; date?: string; n?: number }>;
}

export async function synthesizeCluster(
  _tx: unknown,
  payload: { cluster_id?: string } = {},
): Promise<void> {
  const clusters = payload.cluster_id
    ? await sql<Array<{ id: string; workspace_id: string; label: string }>>`
        SELECT id::text, workspace_id, label FROM topic_clusters WHERE id = ${payload.cluster_id}::uuid
      `
    : await sql<Array<{ id: string; workspace_id: string; label: string }>>`
        SELECT id::text, workspace_id, label FROM topic_clusters
        WHERE level = 0
          AND (last_synthesized_at IS NULL OR last_synthesized_at < last_built_at)
        ORDER BY member_count DESC
        LIMIT 12
      `;

  for (const c of clusters) {
    const lvl = await sql<Array<{ level: number }>>`SELECT level FROM topic_clusters WHERE id = ${c.id}::uuid`;
    if ((lvl[0]?.level ?? 0) > 0) continue;
    const members = await sql<
      Array<{
        id: string;
        content: string;
        who: string | null;
        valid_from: string | null;
        source_id: string | null;
        source_type: string | null;
      }>
    >`
      SELECT m.id::text, m.content, m.who, m.valid_from::text, m.source_id, m.source_type
      FROM topic_cluster_members t
      JOIN memories m ON m.id = t.memory_id
      WHERE t.cluster_id = ${c.id}::uuid AND m.status = 'active'
        AND m.scope IN ('workspace','public')
      ORDER BY t.weight DESC
      LIMIT 24
    `;
    if (members.length < 2) continue;

    const lines = members.map((m, i) => {
      const who = m.who || "unknown";
      const date = (m.valid_from || "").slice(0, 10) || "undated";
      const src = m.source_id ? `${m.source_type || "src"}:${m.source_id}` : "";
      return `${i + 1}. [${who} | ${date} | ${src} | id=${m.id}] ${m.content.slice(0, 220)}`;
    });

    let parsed: Synthesis = {};
    try {
      const raw = await generate(
        env.extractorModel,
        `Topic: ${c.label}\n\nFacts:\n${lines.join("\n").slice(0, 8000)}`,
        { format: "json", system: SYSTEM, temperature: 0.1, max_tokens: 1800 },
      );
      const trimmed = raw.trim();
      const start = trimmed.indexOf("{");
      const end = trimmed.lastIndexOf("}");
      const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
      parsed = JSON.parse(jsonText) as Synthesis;
    } catch (e) {
      console.warn(`[synthesize-cluster] ${c.id} parse failed: ${(e as Error).message}`);
      const whoSet = [...new Set(members.map((m) => m.who).filter((x): x is string => Boolean(x)))];
      parsed = {
        summary: members.slice(0, 3).map((m) => m.content.slice(0, 180)).join(" "),
        consensus: [],
        disputed: [],
        outdated: [],
        sources: whoSet.slice(0, 12).map((who) => ({
          who,
          n: members.filter((m) => m.who === who).length,
        })),
      };
    }

    const summary =
      typeof parsed.summary === "string" && parsed.summary.length > 20
        ? parsed.summary
        : members
            .slice(0, 3)
            .map((m) => m.content)
            .join(" ");

    await sql`
      UPDATE topic_clusters
      SET synthesis = ${sql.json(JSON.parse(JSON.stringify(parsed)))},
          summary = ${summary.slice(0, 2000)},
          last_synthesized_at = now(),
          updated_at = now()
      WHERE id = ${c.id}::uuid
    `;

    const disputed = Array.isArray(parsed.disputed) ? parsed.disputed : [];
    for (const d of disputed.slice(0, 6)) {
      const a = members.find((m) => d.claim_a && m.content.includes(d.claim_a.slice(0, 40)));
      const b = members.find((m) => d.claim_b && m.content.includes(d.claim_b.slice(0, 40)));
      if (!a || !b || a.id === b.id) continue;
      await sql`
        INSERT INTO memory_relations (
          tenant_id, workspace_id, src_memory, dst_memory, kind, confidence, detected_by
        )
        SELECT m.tenant_id, m.workspace_id, ${a.id}::uuid, ${b.id}::uuid,
               'contradicts'::relation_kind, 0.75, 'cluster'
        FROM memories m WHERE m.id = ${a.id}::uuid
        ON CONFLICT DO NOTHING
      `;
    }

    console.log(`[synthesize-cluster] ${c.id} members=${members.length} disputed=${disputed.length}`);
  }
}
