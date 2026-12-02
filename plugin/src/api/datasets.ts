// src/api/datasets.ts — tabular datasets as a generic capability.
// Rows are stored as JSONB with a flexible schema. There is no source-specific
// parser: clients send structured rows, so any source format (Excel, CSV,
// JSON, an API) is reduced to the same shape here.
import { withScope, type Scope } from "../db.ts";

interface CreateDatasetBody {
  name: string;
  description?: string | null;
  schema?: Record<string, unknown>;
  scope?: "private" | "workspace" | "shared" | "public";
  source_document_id?: string | null;
}

export async function createDataset(scope: Scope, body: CreateDatasetBody) {
  if (!body?.name || typeof body.name !== "string") {
    return { status: 400, body: { error: "name is required" } };
  }
  const dscope = body.scope ?? "workspace";
  if (!["private", "workspace", "shared", "public"].includes(dscope)) {
    return { status: 400, body: { error: "invalid scope" } };
  }
  if (body.source_document_id != null && !isUuid(body.source_document_id)) {
    return { status: 400, body: { error: "invalid source_document_id" } };
  }
  const result = await withScope(scope, async (tx) => {
    // agent_id references agents(workspace_id, id): unregistered agent labels
    // (e.g. the default agent of an unbound token) create agent-less datasets,
    // which are workspace-visible, so they may not be private.
    const registered = await tx`SELECT 1 FROM agents WHERE workspace_id = ${scope.workspaceId} AND id = ${scope.agentId}`;
    if (!registered.length && dscope === "private") return { error: "private datasets require a registered agent" };
    const owner = registered.length ? scope.agentId : null;
    const rows = await tx<Array<{ id: string }>>`
      INSERT INTO tabular_datasets (
        tenant_id, workspace_id, agent_id, source_document,
        name, description, schema, scope
      ) VALUES (
        ${scope.tenantId}, ${scope.workspaceId}, ${owner},
        ${body.source_document_id ?? null},
        ${body.name},
        ${body.description ?? null},
        ${JSON.stringify(body.schema ?? {})}::jsonb,
        ${dscope}::memory_scope
      )
      RETURNING id::text
    `;
    return rows[0];
  });
  if ("error" in result) return { status: 400, body: result };
  return { status: 201, body: result };
}

interface AppendRowsBody {
  rows: Array<Record<string, unknown>>;
  start_index?: number;
}

export async function appendRows(
  scope: Scope,
  datasetId: string,
  body: AppendRowsBody,
) {
  if (!Array.isArray(body?.rows) || body.rows.length === 0) {
    return { status: 400, body: { error: "rows[] is required" } };
  }
  if (!isUuid(datasetId)) return { status: 404, body: { error: "dataset not found" } };
  if (body.rows.length > 10000) {
    return { status: 413, body: { error: "max 10000 rows per request" } };
  }
  const result = await withScope(scope, async (tx) => {
    const anyTx = tx as any;
    // RLS plus an explicit workspace check: only accessible datasets accept rows.
    const ds = await tx<Array<{ id: string; row_count: number }>>`
      SELECT id::text, row_count FROM tabular_datasets
      WHERE id = ${datasetId}::uuid AND workspace_id = ${scope.workspaceId}
    `;
    if (!ds.length) return null;
    const startIdx =
      typeof body.start_index === "number" && body.start_index >= 0
        ? body.start_index
        : ds[0].row_count;

    const values = body.rows.map((row, i) => ({
      dataset_id: datasetId,
      row_index: startIdx + i,
      data: row ?? {},
    }));
    const valuesFragment = anyTx(values, "dataset_id", "row_index", "data");
    const inserted = (await anyTx`
      WITH ins AS (
        INSERT INTO tabular_rows ${valuesFragment}
        ON CONFLICT (dataset_id, row_index) DO NOTHING
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM ins
    `) as Array<{ count: number }>;
    return { dataset_id: datasetId, inserted: inserted[0]?.count ?? 0 };
  });
  if (!result) return { status: 404, body: { error: "dataset not found" } };
  return { status: 201, body: result };
}

export async function getDataset(scope: Scope, datasetId: string) {
  if (!isUuid(datasetId)) return { status: 404, body: { error: "not found" } };
  const rows = await withScope(scope, async (tx) => {
    return await tx<Array<Record<string, unknown>>>`
      SELECT id::text, name, description, schema, scope::text, agent_id,
             row_count, created_at, updated_at
      FROM tabular_datasets
      WHERE id = ${datasetId}::uuid AND workspace_id = ${scope.workspaceId}
    `;
  });
  if (!rows.length) return { status: 404, body: { error: "not found" } };
  return { status: 200, body: rows[0] };
}

export async function listDatasets(scope: Scope, limit: number, offset: number) {
  const rows = await withScope(scope, async (tx) => {
    return await tx<Array<Record<string, unknown>>>`
      SELECT id::text, name, description, scope::text, agent_id,
             row_count, created_at, updated_at
      FROM tabular_datasets
      WHERE workspace_id = ${scope.workspaceId}
      ORDER BY updated_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  });
  return { status: 200, body: { items: rows } };
}

// ---------------------------------------------------------------------------
// Query: parameterised filters over JSONB rows. Raw SQL is never accepted.
//
// compileDatasetQuery() turns the request body into SQL text in which every
// client-supplied value — including field paths — is a bind parameter. The only
// fragments spliced into the text come from the closed maps below (operators,
// casts, aggregate functions, sort direction), so there is nothing left to
// inject. It is pure and unit tested (test/datasets.test.ts).
// ---------------------------------------------------------------------------
type FilterOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "exists";
type Cast = "text" | "number" | "timestamp";
interface Filter {
  field: string;
  op: FilterOp;
  value?: unknown;
}
export interface QueryBody {
  filters?: Filter[];
  order_by?: { field: string; dir?: "asc" | "desc"; cast?: Cast };
  limit?: number;
  offset?: number;
  // Aggregations: { op: "count" } or { op: "sum", field: "amount", group_by: ["label"] }.
  agg?: {
    op: "count" | "sum" | "avg" | "min" | "max";
    field?: string;
    group_by?: string[];
  };
}

/** Closed allowlist: client op -> SQL aggregate function. */
export const AGG_FUNCTIONS: Readonly<Record<string, string>> = Object.freeze({
  count: "count",
  sum: "sum",
  avg: "avg",
  min: "min",
  max: "max",
});
const COMPARISON_OPS: Readonly<Record<string, string>> = Object.freeze({
  eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=",
});
const CASTS: Readonly<Record<Cast, string>> = Object.freeze({ text: "", number: "::numeric", timestamp: "::timestamptz" });

// A field is a dotted path of 1-8 segments made of [A-Za-z0-9_], max 128 chars.
const FIELD_RE = /^[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64}){0,7}$/;
export function isValidField(field: unknown): field is string {
  return typeof field === "string" && field.length <= 128 && FIELD_RE.test(field);
}

function inferCast(v: unknown): Cast {
  if (typeof v === "number") return "number";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return "timestamp";
  return "text";
}

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? Math.trunc(v) : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
}

export type CompiledQuery =
  | { error: string }
  | { kind: "aggregate"; text: string; params: unknown[]; op: string; field?: string; groupBy: string[] }
  | { kind: "rows"; text: string; countText: string; params: unknown[]; countParams: unknown[]; limit: number; offset: number };

export function compileDatasetQuery(datasetId: string, body: QueryBody | undefined): CompiledQuery {
  const params: unknown[] = [datasetId];
  const bind = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  /** Bind a field path once and return the JSONB text expression for it. */
  const pathExpr = (field: string, cast: Cast = "text") => `((data #>> ${bind(field.split("."))}::text[])${CASTS[cast]})`;

  const filters = body?.filters ?? [];
  if (!Array.isArray(filters) || filters.length > 50) return { error: "filters must be an array (max 50)" };
  const where: string[] = ["dataset_id = $1::uuid"];
  for (const f of filters) {
    if (!f || !isValidField(f.field)) return { error: "invalid filter field" };
    if (f.op === "exists") {
      where.push(`data #> ${bind(f.field.split("."))}::text[] IS NOT NULL`);
    } else if (f.op === "in") {
      if (!Array.isArray(f.value) || f.value.length > 1000) return { error: "op=in requires an array value (max 1000)" };
      where.push(`${pathExpr(f.field)} = ANY(${bind(f.value.map((v) => String(v)))}::text[])`);
    } else if (f.op === "contains") {
      let obj: unknown = f.value;
      const path = f.field.split(".");
      for (let i = path.length - 1; i >= 0; i--) obj = { [path[i]]: obj };
      where.push(`data @> ${bind(JSON.stringify(obj))}::jsonb`);
    } else if (typeof f.op === "string" && Object.hasOwn(COMPARISON_OPS, f.op)) {
      const cast = inferCast(f.value);
      const value = cast === "number" ? f.value : String(f.value);
      where.push(`${pathExpr(f.field, cast)} ${COMPARISON_OPS[f.op]} ${bind(value)}${CASTS[cast]}`);
    } else {
      return { error: "unsupported filter op" };
    }
  }
  const whereClause = where.join(" AND ");
  const limit = clampInt(body?.limit, 100, 1, 5000);
  const offset = clampInt(body?.offset, 0, 0, 1_000_000);

  if (body?.agg) {
    const agg = body.agg;
    if (typeof agg.op !== "string" || !Object.hasOwn(AGG_FUNCTIONS, agg.op)) {
      return { error: "agg.op must be one of count, sum, avg, min, max" };
    }
    const fn = AGG_FUNCTIONS[agg.op];
    const groupBy = agg.group_by ?? [];
    if (!Array.isArray(groupBy) || groupBy.length > 5 || !groupBy.every(isValidField)) {
      return { error: "agg.group_by must be up to 5 valid fields" };
    }
    let aggExpr: string;
    if (agg.field === undefined && agg.op === "count") {
      aggExpr = "count(*)::numeric";
    } else {
      if (!isValidField(agg.field)) return { error: "agg.field invalid" };
      aggExpr = agg.op === "count" ? `count(${pathExpr(agg.field)})::numeric` : `${fn}(${pathExpr(agg.field, "number")})`;
    }
    // Each group expression binds its path once and is reused verbatim in
    // GROUP BY, so Postgres sees the same expression in both places.
    const groupExprs = groupBy.map((g) => pathExpr(g));
    const select = [...groupExprs.map((e, i) => `${e} AS g${i}`), `${aggExpr} AS value`].join(", ");
    const text = `SELECT ${select} FROM tabular_rows WHERE ${whereClause}` +
      (groupExprs.length ? ` GROUP BY ${groupExprs.join(", ")}` : "") +
      ` ORDER BY value DESC NULLS LAST LIMIT ${bind(limit)}`;
    return { kind: "aggregate", text, params, op: agg.op, field: agg.field, groupBy };
  }

  const countParams = [...params];
  const countText = `SELECT count(*)::int AS n FROM tabular_rows WHERE ${whereClause}`;
  let order = "row_index ASC";
  if (body?.order_by !== undefined) {
    const ob = body.order_by;
    if (!ob || !isValidField(ob.field)) return { error: "invalid order_by field" };
    const cast: Cast = ob.cast === "number" || ob.cast === "timestamp" ? ob.cast : "text";
    order = `${pathExpr(ob.field, cast)} ${ob.dir === "desc" ? "DESC" : "ASC"} NULLS LAST, row_index ASC`;
  }
  const text = `SELECT row_index, data FROM tabular_rows WHERE ${whereClause} ORDER BY ${order} LIMIT ${bind(limit)} OFFSET ${bind(offset)}`;
  return { kind: "rows", text, countText, params, countParams, limit, offset };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

export async function queryDataset(scope: Scope, datasetId: string, body: QueryBody) {
  if (!isUuid(datasetId)) return { status: 404, body: { error: "dataset not found" } };
  const compiled = compileDatasetQuery(datasetId, body);
  if ("error" in compiled) return { status: 400, body: { error: compiled.error } };

  const result = await withScope(scope, async (tx) => {
    // Dataset visibility (RLS) plus an explicit workspace check.
    const ds = await tx`SELECT id FROM tabular_datasets WHERE id = ${datasetId}::uuid AND workspace_id = ${scope.workspaceId}`;
    if (!ds.length) return null;
    const unsafeTx = tx as unknown as { unsafe: (q: string, p: unknown[]) => Promise<Array<Record<string, unknown>>> };
    if (compiled.kind === "aggregate") {
      const rows = await unsafeTx.unsafe(compiled.text, compiled.params);
      const items = rows.map((r) => {
        const out: Record<string, unknown> = { value: r.value === null ? null : Number(r.value) };
        compiled.groupBy.forEach((name, i) => (out[name] = r[`g${i}`]));
        return out;
      });
      return { aggregate: { op: compiled.op, field: compiled.field, group_by: compiled.groupBy }, items };
    }
    const rows = await unsafeTx.unsafe(compiled.text, compiled.params);
    const cnt = await unsafeTx.unsafe(compiled.countText, compiled.countParams);
    return {
      rows: rows.map((r) => ({ row_index: r.row_index, data: r.data })),
      total: (cnt[0] as { n?: number } | undefined)?.n ?? 0,
      limit: compiled.limit,
      offset: compiled.offset,
    };
  });
  if (!result) return { status: 404, body: { error: "dataset not found" } };
  return { status: 200, body: result };
}

export async function deleteDataset(scope: Scope, datasetId: string) {
  if (!isUuid(datasetId)) return { status: 404, body: { error: "not found" } };
  const result = await withScope(scope, async (tx) => {
    const rows = await tx`DELETE FROM tabular_datasets WHERE id = ${datasetId}::uuid AND workspace_id = ${scope.workspaceId} RETURNING id`;
    return rows.length > 0;
  });
  return { status: result ? 204 : 404, body: result ? null : { error: "not found" } };
}
