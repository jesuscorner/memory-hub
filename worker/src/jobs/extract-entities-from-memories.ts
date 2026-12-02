// src/jobs/extract-entities-from-memories.ts
// Extracts named entities from active memories, links them to the knowledge graph.
// Includes canonicalization, stoplist, and confidence thresholds.
import { sql, env } from "../db.ts";
import { generate } from "../ollama.ts";

interface ExtractedEntity {
  name: string;
  type: string;
  aliases?: string[];
}
interface ExtractedRelation {
  src: string;
  dst: string;
  type: string;
  confidence?: number;
}
interface EntityExtractionResult {
  entities: ExtractedEntity[];
  relations?: ExtractedRelation[];
}

const SYSTEM_PROMPT = `You are an entity extraction system. Extract named entities from the given memory text.
Return JSON:
{
  "entities": [{"name": "canonical name", "type": "person|project|tool|concept|place|organization|preference|skill", "aliases": ["alt name"]}],
  "relations": [{"src": "entity name", "dst": "entity name", "type": "uses|prefers|knows|created|mentioned|part_of|related_to", "confidence": 0.5}]
}
Only include entities clearly mentioned. Empty arrays if none.`;

const STOPLIST: Set<string> = new Set([
  "memory", "memories", "memory hub", "memoryhub", "system", "data", "value",
  "config", "configuration", "error", "warning", "status", "count", "query",
  "response", "request", "content", "text", "file", "document", "chunk",
  "embedding", "vector", "model", "api", "endpoint", "url", "token",
  "extract", "classify", "chunk", "embed", "summarize", "sync",
  "4096-dim", "dim", "token count", "word count",
  "user", "agent", "workspace", "tenant", "pipeline", "job",
  "false", "true", "null", "undefined", "none", "ok",
  "redis", "postgres", "docker", "bun", "node", "node.js",
]);

const MIN_CONFIDENCE = 0.6;

function normalize(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isStoplisted(name: string): boolean {
  const norm = normalize(name);
  if (!norm || norm.length < 2) return true;
  if (STOPLIST.has(norm)) return true;
  if (/^\d+$/.test(norm)) return true;
  return false;
}

function pickCanonicalType(types: string[]): string {
  // Prefer more specific types
  const priority = ["person", "organization", "project", "tool", "place", "skill", "preference", "concept"];
  for (const t of priority) {
    if (types.includes(t)) return t;
  }
  return types[0] ?? "concept";
}

export async function extractEntitiesFromMemories(_db?: unknown, payload: { memory_ids?: string[] } = {}, dependencies = { generate }): Promise<{ processed: number; entities_created: number; relations_created: number; merged: number }> {
  const unprocessed = await sql`
    SELECT m.id::text, m.content, m.workspace_id, m.tenant_id, m.agent_id
    FROM memories m
    LEFT JOIN entity_mentions em ON em.source_id = m.id::uuid AND em.source_type = 'memory'
    WHERE m.status = 'active' AND em.id IS NULL AND m.entities_extracted_at IS NULL
      -- Entities and relations are workspace-visible (GET /entities/graph,
      -- /proactive-context, search boosts): never derive them from private or
      -- shared memories.
      AND m.scope IN ('workspace','public')
      ${payload.memory_ids ? sql`AND m.id = ANY(${payload.memory_ids}::uuid[])` : sql``}
    ORDER BY m.pinned DESC, m.importance DESC, m.created_at DESC
    LIMIT 25
  `;

  let entitiesCreated = 0;
  let relationsCreated = 0;
  let merged = 0;
  let processed = 0;
  const failures: Error[] = [];

  for (const mem of unprocessed) {
    try {
      const raw = await dependencies.generate(env.extractorModel, mem.content, {
        format: "json",
        system: SYSTEM_PROMPT,
        temperature: 0.1,
      });

      let result: EntityExtractionResult;
      result = JSON.parse(raw);
      if (!Array.isArray(result.entities)) throw new Error("invalid entity extraction result");
      if (result.entities.some(e => !e || typeof e.name !== "string" || typeof e.type !== "string" || (e.aliases && (!Array.isArray(e.aliases) || e.aliases.some(a => typeof a !== "string"))))) throw new Error("invalid extracted entity");
      if (result.relations && (!Array.isArray(result.relations) || result.relations.some(r => !r || typeof r.src !== "string" || typeof r.dst !== "string" || typeof r.type !== "string"))) throw new Error("invalid extracted relation");
      await sql.begin(async (tx) => {
      const claimed = await tx`SELECT id FROM memories WHERE id = ${mem.id} AND entities_extracted_at IS NULL FOR UPDATE`;
      if (!claimed.length) return;



      // Filter stoplisted entities
      const validEntities = result.entities.filter((e) => !isStoplisted(e.name));


      // Group by normalized name for canonicalization
      const byNormName: Map<string, ExtractedEntity[]> = new Map();
      for (const ent of validEntities) {
        const norm = normalize(ent.name);
        if (!byNormName.has(norm)) byNormName.set(norm, []);
        byNormName.get(norm)!.push(ent);
      }

      const entityIds: Map<string, string> = new Map();

      for (const [normName, group] of byNormName) {
        const canonicalName = group[0].name;
        const allTypes = group.map((g) => g.type);
        const canonicalType = pickCanonicalType(allTypes);
        const allAliases = Array.from(new Set(group.flatMap((g) => g.aliases ?? []).map(normalize).filter((a) => a !== normName)));

        // Check for existing entity with same normalized name (any type)
        const existing = await tx`
          SELECT id::text, entity_type FROM entities
          WHERE workspace_id = ${mem.workspace_id} AND normalized_name = ${normName}
          LIMIT 1
        `;

        let entityId: string;
        if (existing.length > 0) {
          entityId = existing[0].id;
          // Merge: update canonical name/type if more specific, add aliases
          await tx`
            UPDATE entities SET
              last_seen_at = now(),
              mention_count = mention_count + 1,
              updated_at = now(),
              aliases = array(SELECT DISTINCT unnest(entities.aliases || ${allAliases}::text[]))
            WHERE id = ${entityId}::uuid
          `;
          merged++;
        } else {
          const inserted = await tx`
            INSERT INTO entities (tenant_id, workspace_id, entity_type, canonical_name, normalized_name, aliases)
            VALUES (${mem.tenant_id}, ${mem.workspace_id}, ${canonicalType}, ${canonicalName}, ${normName}, ${allAliases}::text[])
            ON CONFLICT (workspace_id, normalized_name, entity_type)
            DO UPDATE SET last_seen_at = now(), mention_count = entities.mention_count + 1
            RETURNING id::text
          `;
          entityId = inserted[0].id;
          entitiesCreated++;
        }

        // Map all original names to this entity
        for (const g of group) {
          entityIds.set(g.name.toLowerCase(), entityId);
        }
        entityIds.set(normName, entityId);
      }

      // Create mentions
      for (const ent of validEntities) {
        const eid = entityIds.get(ent.name.toLowerCase()) ?? entityIds.get(normalize(ent.name));
        if (!eid) continue;
        await tx`
          INSERT INTO entity_mentions (entity_id, source_type, source_id, confidence)
          VALUES (${eid}::uuid, 'memory', ${mem.id}::uuid, 0.85)
          ON CONFLICT (entity_id, source_type, source_id) DO NOTHING
        `;
      }

      // Create relations with confidence threshold
      if (result.relations) {
        for (const rel of result.relations) {
          const conf = rel.confidence ?? 0.6;
          if (conf < MIN_CONFIDENCE) continue;

          const srcId = entityIds.get(rel.src.toLowerCase()) ?? entityIds.get(normalize(rel.src));
          const dstId = entityIds.get(rel.dst.toLowerCase()) ?? entityIds.get(normalize(rel.dst));
          if (!srcId || !dstId || srcId === dstId) continue;

          await tx`
            INSERT INTO entity_relations (src_entity, dst_entity, relation_type, confidence, detected_by)
            VALUES (${srcId}::uuid, ${dstId}::uuid, ${rel.type}, ${conf}, 'llm-extractor')
            ON CONFLICT (src_entity, dst_entity, relation_type) DO NOTHING
          `;
          relationsCreated++;
        }
      }
      await tx`UPDATE memories SET entities_extracted_at = now() WHERE id = ${mem.id}`;
      });
      processed++;
    } catch (e) {
      failures.push(e as Error);
      console.error(`[extract-entities] failed memory ${mem.id}; job will not be reported done`);
    }
  }

  if (failures.length) throw new AggregateError(failures, `entity extraction failed for ${failures.length} of ${unprocessed.length} memories`);
  return { processed, entities_created: entitiesCreated, relations_created: relationsCreated, merged };
}
