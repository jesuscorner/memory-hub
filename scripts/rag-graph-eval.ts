import fs from "node:fs";
import { sql } from "/app/src/db.ts";

const file = process.argv[2] ?? "/tmp/graph-golden-set.json";
const golden = JSON.parse(fs.readFileSync(file, "utf8")) as {
  cases: Array<{ id: string; entities?: string[]; relations?: Array<{ src: string; type: string; dst: string }> }>;
};

async function entityExists(name: string): Promise<boolean> {
  const rows = await sql<Array<{ exists: boolean }>>`
    SELECT EXISTS(
      SELECT 1 FROM entities
      WHERE lower(canonical_name) = lower(${name})
         OR normalized_name = lower(regexp_replace(${name}, '[^a-zA-Z0-9 ]', '', 'g'))
    ) AS exists
  `;
  return rows[0]?.exists === true;
}

async function relationExists(src: string, type: string, dst: string): Promise<boolean> {
  const rows = await sql<Array<{ exists: boolean }>>`
    SELECT EXISTS(
      SELECT 1
      FROM entity_relations r
      JOIN entities s ON s.id = r.src_entity
      JOIN entities d ON d.id = r.dst_entity
      WHERE lower(s.canonical_name) = lower(${src})
        AND lower(d.canonical_name) = lower(${dst})
        AND r.relation_type = ${type}
    ) AS exists
  `;
  return rows[0]?.exists === true;
}

const results = [];
for (const testCase of golden.cases) {
  const entityChecks = [];
  for (const entity of testCase.entities ?? []) {
    entityChecks.push({ entity, exists: await entityExists(entity) });
  }
  const relationChecks = [];
  for (const relation of testCase.relations ?? []) {
    relationChecks.push({ ...relation, exists: await relationExists(relation.src, relation.type, relation.dst) });
  }
  const passed = entityChecks.every((item) => item.exists) && relationChecks.every((item) => item.exists);
  results.push({ id: testCase.id, passed, entities: entityChecks, relations: relationChecks });
}

const passed = results.filter((result) => result.passed).length;
const report = { total: results.length, passed, failed: results.length - passed, passRate: results.length ? passed / results.length : 0, results };
console.log(JSON.stringify(report, null, 2));
await sql.end({ timeout: 5 });
if (report.failed > 0) process.exit(1);
