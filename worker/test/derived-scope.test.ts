// Derived data (topics, dossiers, entities, topic summaries) is visible to the
// whole workspace, so the jobs that build it must only read workspace/public
// memories. Regression: they used to read private memories too.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createFakeDb, type Recorded } from "./fake-db.ts";

let respond: (call: Recorded) => unknown[] = () => [];
const db = createFakeDb((call) => respond(call));
const real = await import("../src/db.ts");
mock.module("../src/db.ts", () => ({ ...real, sql: db.sql }));
mock.module("../src/ollama.ts", () => ({
  generate: async () => "{}",
  embedBatch: async () => [],
  embed: async () => [],
  vec: (v: number[]) => `[${v.join(",")}]`,
  OllamaUnavailableError: class extends Error {},
}));

const { clusterTopics } = await import("../src/jobs/cluster-topics.ts");
const { synthesizeCluster } = await import("../src/jobs/synthesize-cluster.ts");
const { extractEntitiesFromMemories } = await import("../src/jobs/extract-entities-from-memories.ts");
const { buildTopicSummaries } = await import("../src/jobs/build-hierarchical-summaries.ts");

const SHARED_ONLY = /\bscope IN \('workspace','public'\)/;

/** Every statement that reads memory rows must carry the shared-scope filter. */
function expectMemoryReadsScoped() {
  const reads = db.calls.filter((c) => /\b(FROM|JOIN) memories\b/.test(c.text) && !/^(INSERT|UPDATE|DELETE)/.test(c.text));
  expect(reads.length).toBeGreaterThan(0);
  for (const c of reads) expect(c.text).toMatch(SHARED_ONLY);
}

beforeEach(() => {
  db.calls.length = 0;
  respond = () => [];
});

describe("derived-data jobs ignore private and shared memories", () => {
  test("cluster_topics (workspace discovery and fact selection)", async () => {
    respond = (c) => (/SELECT DISTINCT workspace_id, tenant_id FROM memories/.test(c.text) ? [{ workspace_id: "ws", tenant_id: "t" }] : []);
    await clusterTopics(null, { workspace_id: "ws" });
    await clusterTopics(null, {});
    expectMemoryReadsScoped();
  });

  test("synthesize_cluster (cluster members)", async () => {
    respond = (c) => (/FROM topic_clusters WHERE id/.test(c.text) ? [{ id: "c1", workspace_id: "ws", label: "x", level: 0 }] : []);
    await synthesizeCluster(null, { cluster_id: "c1" });
    expectMemoryReadsScoped();
  });

  test("extract_entities (memory selection)", async () => {
    await extractEntitiesFromMemories(undefined, {});
    await extractEntitiesFromMemories(undefined, { memory_ids: ["00000000-0000-4000-8000-000000000001"] });
    expectMemoryReadsScoped();
  });

  test("topic summaries (agent_id NULL, workspace-visible)", async () => {
    respond = (c) => (/FROM entities e WHERE e.mention_count/.test(c.text) ? [{ id: "e1", canonical_name: "X", workspace_id: "ws", tenant_id: "t" }] : []);
    await buildTopicSummaries();
    expectMemoryReadsScoped();
  });
});

describe("existing derived data is reconciled with the scope rule (CodeRabbit r2)", () => {
  test("cluster_topics reconciles first and drops clusters of a workspace below the threshold", async () => {
    respond = (c) => {
      if (/FROM workspaces WHERE id/.test(c.text)) return [{ workspace_id: "ws", tenant_id: "t" }];
      return []; // no eligible facts left
    };
    await clusterTopics(null, { workspace_id: "ws" });
    expect(db.calls[0].text).toContain("derived_data_reconcile");
    const del = db.calls.find((c) => /^DELETE FROM topic_clusters WHERE workspace_id/.test(c.text));
    expect(del).toBeDefined();
    expect(del!.values).toContain("ws");
  });

  test("the periodic run also visits workspaces that only have old clusters", async () => {
    respond = (c) => (/UNION/.test(c.text) ? [{ workspace_id: "old-ws", tenant_id: "t" }] : []);
    await clusterTopics(null, {});
    const pick = db.calls.find((c) => /UNION/.test(c.text));
    expect(pick?.text).toContain("FROM topic_clusters");
    // The old-cluster workspace is processed: with no eligible facts its clusters go.
    const del = db.calls.find((c) => /^DELETE FROM topic_clusters WHERE workspace_id/.test(c.text));
    expect(del?.values).toContain("old-ws");
  });

  test("clusters survive when eligible facts are only waiting for embeddings", async () => {
    respond = (c) => {
      if (/FROM workspaces WHERE id/.test(c.text)) return [{ workspace_id: "ws", tenant_id: "t" }];
      if (/AS missing/.test(c.text)) return [{ eligible: 50, missing: 49 }];
      return []; // embedded subset is below the threshold
    };
    await clusterTopics(null, { workspace_id: "ws" });
    const del = db.calls.find((c) => /^DELETE FROM topic_clusters WHERE workspace_id/.test(c.text));
    expect(del).toBeUndefined();
  });

  test("topic summaries reconcile before skipping topics that already have a summary", async () => {
    await buildTopicSummaries();
    const r = db.calls.findIndex((c) => c.text.includes("derived_data_reconcile"));
    const t = db.calls.findIndex((c) => /FROM entities e WHERE e.mention_count/.test(c.text));
    expect(r).toBeGreaterThanOrEqual(0);
    expect(t).toBeGreaterThan(r);
  });
});
