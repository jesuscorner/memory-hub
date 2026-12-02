import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createFakeDb } from "./fake-db.ts";

const db = createFakeDb();
mock.module("../src/db.ts", () => db);
// No embedder: search runs the lexical path only, which is what we inspect.
mock.module("../src/embed.ts", () => ({
  embed: async () => null,
  embedBatch: async () => null,
  vectorLiteral: (v: number[]) => `[${v.join(",")}]`,
}));
const { searchCore } = await import("../src/search/core.ts");

const scope = { tenantId: "t", userId: "u", workspaceId: "ws", agentId: "default", isAdmin: false };

// Words that used to trigger hard-coded benchmark expansions.
const TRIGGER_QUERY = "technology price google servers prediction infrastructure outsourcing";
const INJECTED = ["Pope Leo", "DeepSeek", "75%", "Polymarket", "Kalshi", "Netherlands", "GitHub Actions", "LocalAI", "alternativas", "descuento"];

function allValues(): string[] {
  const out: string[] = [];
  for (const c of db.calls) {
    for (const v of c.values) {
      if (Array.isArray(v)) out.push(...v.map(String));
      else if (typeof v === "string") out.push(v);
    }
  }
  return out;
}

beforeEach(() => {
  db.calls.length = 0;
});

describe("search has no benchmark-specific query expansion (regression)", () => {
  test("trigger words do not inject unrelated terms into FTS or lexical boost", async () => {
    await searchCore(scope, { query: TRIGGER_QUERY, k: 5 });
    expect(db.calls.length).toBeGreaterThan(0);
    const values = allValues();
    for (const injected of INJECTED) {
      expect(values.some((v) => v.includes(injected))).toBe(false);
    }
  });

  test("lexical terms are only the query's own words", async () => {
    await searchCore(scope, { query: "What does the deployment runbook say about rollback", k: 5 });
    const arrays = db.calls.flatMap((c) => c.values.filter(Array.isArray)) as string[][];
    expect(arrays.length).toBeGreaterThan(0);
    for (const terms of arrays) {
      for (const t of terms) expect(["deployment", "runbook", "rollback"]).toContain(t);
    }
  });
});

describe("document chunk queries filter by workspace explicitly (not only RLS)", () => {
  test("every statement over documents carries workspace_id = caller workspace", async () => {
    await searchCore(scope, { query: "deployment runbook rollback", k: 5, include_memories: false });
    const docReads = db.calls.filter((c) => /JOIN documents d/.test(c.text));
    expect(docReads.length).toBeGreaterThan(0);
    for (const c of docReads) {
      const m = c.text.match(/d\.workspace_id = \$(\d+)/);
      expect(m).not.toBeNull();
      expect(c.values[Number(m![1]) - 1]).toBe("ws");
    }
  });
});
