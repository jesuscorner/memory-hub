import { sql } from "/app/src/db.ts";
import { extractEntitiesFromMemories } from "/app/src/jobs/extract-entities-from-memories.ts";

let rounds = 4;
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--rounds") rounds = Number.parseInt(process.argv[++i] ?? "4", 10);
  else throw new Error(`Unknown argument: ${arg}`);
}

if (process.env.RAG_GRAPH_BUILD_APPLY !== "1") {
  throw new Error("Refusing to build graph: set RAG_GRAPH_BUILD_APPLY=1");
}

const results = [];
for (let i = 0; i < rounds; i++) {
  const result = await extractEntitiesFromMemories();
  results.push(result);
  if (result.processed === 0) break;
}

const [counts] = await sql<Array<{ entities: number; mentions: number; relations: number }>>`
  SELECT
    (SELECT count(*) FROM entities)::int AS entities,
    (SELECT count(*) FROM entity_mentions)::int AS mentions,
    (SELECT count(*) FROM entity_relations)::int AS relations
`;

console.log(JSON.stringify({ rounds, results, counts }, null, 2));
await sql.end({ timeout: 5 });
