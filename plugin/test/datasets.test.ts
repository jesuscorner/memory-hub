import { describe, expect, mock, test } from "bun:test";
import { createFakeDb } from "./fake-db.ts";

const db = createFakeDb();
mock.module("../src/db.ts", () => db);
const { compileDatasetQuery, AGG_FUNCTIONS, isValidField } = await import("../src/api/datasets.ts");

const DS = "00000000-0000-4000-8000-000000000000";

// The payloads proven exploitable against the previous implementation.
const INJECTIONS = [
  "length((select string_agg(id, chr(44)) from tenants))::numeric + sum",
  "length(current_user || set_config('app.is_admin','true',true))::numeric + sum",
  "sum); DROP TABLE memories; --",
  "pg_sleep",
  "SUM",
];

describe("dataset aggregate allowlist", () => {
  test("only count/sum/avg/min/max are accepted", () => {
    expect(Object.keys(AGG_FUNCTIONS).sort()).toEqual(["avg", "count", "max", "min", "sum"]);
    for (const op of ["count", "sum", "avg", "min", "max"]) {
      const q = compileDatasetQuery(DS, { agg: { op: op as "sum", field: "amount" } });
      expect("error" in q).toBe(false);
    }
  });

  for (const op of INJECTIONS) {
    test(`rejects injected agg.op: ${op.slice(0, 40)}`, () => {
      const q = compileDatasetQuery(DS, { agg: { op: op as "sum", field: "amount" } });
      expect(q).toEqual({ error: "agg.op must be one of count, sum, avg, min, max" });
    });
  }

  test("prototype keys are not ops", () => {
    for (const op of ["constructor", "__proto__", "toString"]) {
      expect("error" in compileDatasetQuery(DS, { agg: { op: op as "sum", field: "amount" } })).toBe(true);
    }
  });

  test("agg.field and group_by are validated", () => {
    expect("error" in compileDatasetQuery(DS, { agg: { op: "sum", field: "amount') FROM x--" } })).toBe(true);
    expect("error" in compileDatasetQuery(DS, { agg: { op: "sum", field: "amount", group_by: ["a}', '1"] } })).toBe(true);
    expect("error" in compileDatasetQuery(DS, { agg: { op: "sum" } })).toBe(true);
  });
});

describe("dataset query compilation", () => {
  test("field paths and values are bind parameters, never SQL text", () => {
    const q = compileDatasetQuery(DS, {
      filters: [{ field: "meta.label", op: "eq", value: "x' OR 1=1 --" }],
      order_by: { field: "amount", dir: "desc", cast: "number" },
      agg: undefined,
      limit: 10,
    });
    if ("error" in q || q.kind !== "rows") throw new Error("expected rows query");
    expect(q.text).not.toContain("meta");
    expect(q.text).not.toContain("label");
    expect(q.text).not.toContain("OR 1=1");
    expect(q.params).toContainEqual(["meta", "label"]);
    expect(q.params).toContain("x' OR 1=1 --");
  });

  test("group-by expressions reuse the same parameter in SELECT and GROUP BY", () => {
    const q = compileDatasetQuery(DS, { agg: { op: "sum", field: "amount", group_by: ["label"] } });
    if ("error" in q || q.kind !== "aggregate") throw new Error("expected aggregate");
    const expr = q.text.match(/SELECT (\(\(data #>> \$\d+::text\[\]\)\)) AS g0/)![1];
    expect(q.text).toContain(`GROUP BY ${expr}`);
    expect(q.text).toMatch(/sum\(\(\(data #>> \$\d+::text\[\]\)::numeric\)\) AS value/);
  });

  test("only allowlisted operators, casts and functions appear in the text", () => {
    const q = compileDatasetQuery(DS, {
      filters: [
        { field: "a", op: "gte", value: 3 },
        { field: "b", op: "in", value: ["x", "y"] },
        { field: "c", op: "exists" },
        { field: "d", op: "contains", value: { k: 1 } },
      ],
    });
    if ("error" in q) throw new Error(q.error);
    const stripped = q.text.replace(/\$\d+/g, "?");
    expect(stripped).toBe(
      "SELECT row_index, data FROM tabular_rows WHERE dataset_id = ?::uuid AND ((data #>> ?::text[])::numeric) >= ?::numeric " +
        "AND ((data #>> ?::text[])) = ANY(?::text[]) AND data #> ?::text[] IS NOT NULL AND data @> ?::jsonb " +
        "ORDER BY row_index ASC LIMIT ? OFFSET ?",
    );
  });

  test("unknown filter ops and bad fields are rejected", () => {
    expect("error" in compileDatasetQuery(DS, { filters: [{ field: "a", op: "like" as "eq", value: 1 }] })).toBe(true);
    expect("error" in compileDatasetQuery(DS, { filters: [{ field: "a b", op: "eq", value: 1 }] })).toBe(true);
    expect("error" in compileDatasetQuery(DS, { order_by: { field: "a;drop" } })).toBe(true);
    expect(isValidField("a.b.c")).toBe(true);
    expect(isValidField("a..b")).toBe(false);
  });

  test("limit/offset are clamped integers bound as parameters", () => {
    const q = compileDatasetQuery(DS, { limit: "1; DROP" as unknown as number, offset: -5 });
    if ("error" in q || q.kind !== "rows") throw new Error("expected rows");
    expect(q.limit).toBe(100);
    expect(q.offset).toBe(0);
    expect(q.text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/);
  });
});
