// eval/run.ts — retrieval quality harness for memory hub /search.
//
// Usage: bun run eval/run.ts [dataset.jsonl]
// Env:
//   HUB_URL  (default http://localhost:7780)
//   TOKEN    (Bearer token; required)
//   WS       (X-Workspace-Id, default 'default-ws')
//   K        (top-k, default 10)
//   RERANK   ('1' to enable, default '0')
//   SEED     (optional JSONL of synthetic memories to POST /memories before querying,
//             e.g. eval/datasets/sample-seed.jsonl; use a throwaway workspace)
//   SEED_WAIT_MS (wait after seeding so the worker can embed/classify, default 5000)

import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

interface Sample {
  query: string;
  expected_substrings?: string[];
  expected_ids?: string[];
  min_recall_k?: number;
}

interface Hit {
  id: string;
  content?: string;
  score?: number;
}

interface SearchResp {
  memories?: Hit[];
  chunks?: Hit[];
}

const HUB = process.env.HUB_URL ?? "http://localhost:7780";
const TOKEN = process.env.TOKEN ?? process.env.BOOTSTRAP_ADMIN_TOKEN ?? "";
const WS = process.env.WS ?? "default-ws";
const K = parseInt(process.env.K ?? "10", 10);
const RERANK = process.env.RERANK === "1";
const SEED = process.env.SEED ?? "";
const SEED_WAIT_MS = parseInt(process.env.SEED_WAIT_MS ?? "5000", 10);

if (!TOKEN) {
  console.error("error: TOKEN (or BOOTSTRAP_ADMIN_TOKEN) env var required");
  process.exit(2);
}

const dataset = process.argv[2] ?? "eval/datasets/sample.jsonl";
const raw = readFileSync(dataset, "utf-8");
const samples: Sample[] = raw
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => JSON.parse(l));

interface SampleResult {
  query: string;
  hit: boolean;
  first_rank: number | null;
  latency_ms: number;
  returned: number;
  matched_substring?: string;
  matched_id?: string;
}

if (SEED) {
  const seeds = readFileSync(SEED, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  let ok = 0;
  for (const m of seeds) {
    const r = await fetch(`${HUB}/memories`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-workspace-id": WS,
      },
      body: JSON.stringify({ tags: ["eval-seed"], ...m }),
    });
    if (r.ok) ok++;
    else console.error(`[eval] seed failed → HTTP ${r.status}`);
  }
  console.log(`[eval] seeded ${ok}/${seeds.length} memories from ${SEED}; waiting ${SEED_WAIT_MS}ms`);
  await new Promise((res) => setTimeout(res, SEED_WAIT_MS));
}

const results: SampleResult[] = [];

for (const s of samples) {
  const t0 = performance.now();
  const r = await fetch(`${HUB}/search`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      "x-workspace-id": WS,
    },
    body: JSON.stringify({ query: s.query, k: K, rerank: RERANK }),
  });
  const latency_ms = performance.now() - t0;
  if (!r.ok) {
    console.error(`[eval] query=${JSON.stringify(s.query)} → HTTP ${r.status}`);
    results.push({ query: s.query, hit: false, first_rank: null, latency_ms, returned: 0 });
    continue;
  }
  const j = (await r.json()) as SearchResp;
  const hits: Hit[] = [...(j.memories ?? []), ...(j.chunks ?? [])];

  let firstRank: number | null = null;
  let matchedSub: string | undefined;
  let matchedId: string | undefined;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const content = (h.content ?? "").toLowerCase();
    if (s.expected_ids && s.expected_ids.includes(h.id)) {
      firstRank = i + 1;
      matchedId = h.id;
      break;
    }
    if (s.expected_substrings) {
      const found = s.expected_substrings.find((ss) => content.includes(ss.toLowerCase()));
      if (found) {
        firstRank = i + 1;
        matchedSub = found;
        break;
      }
    }
  }
  results.push({
    query: s.query,
    hit: firstRank !== null,
    first_rank: firstRank,
    latency_ms,
    returned: hits.length,
    matched_substring: matchedSub,
    matched_id: matchedId,
  });
}

const n = results.length;
const hits = results.filter((r) => r.hit).length;
const recall = n > 0 ? hits / n : 0;
const mrr =
  n > 0
    ? results.reduce((acc, r) => acc + (r.first_rank ? 1 / r.first_rank : 0), 0) / n
    : 0;
const lats = results.map((r) => r.latency_ms).sort((a, b) => a - b);
const p50 = lats[Math.floor(lats.length * 0.5)] ?? 0;
const p95 = lats[Math.floor(lats.length * 0.95)] ?? 0;
const avg = lats.reduce((a, b) => a + b, 0) / Math.max(1, lats.length);

console.log("");
console.log("dataset:", dataset);
console.log("samples:", n, " rerank:", RERANK, " k:", K);
console.log("─────────────────────────────────────────");
for (const r of results) {
  const status = r.hit ? `HIT@${r.first_rank}` : "MISS  ";
  const matched = r.matched_substring ? ` "${r.matched_substring}"` : r.matched_id ? ` ${r.matched_id}` : "";
  console.log(`${status}  ${r.latency_ms.toFixed(0)}ms  ${r.query}${matched}`);
}
console.log("─────────────────────────────────────────");
console.log(`recall@${K}:  ${(recall * 100).toFixed(1)}%  (${hits}/${n})`);
console.log(`MRR:        ${mrr.toFixed(3)}`);
console.log(`latency:    avg=${avg.toFixed(0)}ms  p50=${p50.toFixed(0)}ms  p95=${p95.toFixed(0)}ms`);

const summary = {
  dataset,
  seed: SEED || null,
  timestamp: new Date().toISOString(),
  hub_url: HUB,
  k: K,
  rerank: RERANK,
  samples: n,
  recall_at_k: recall,
  mrr,
  latency_ms: { avg, p50, p95 },
  per_sample: results,
};

const outDir = "eval/results";
if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
const outFile = `${outDir}/${summary.timestamp.replace(/[:.]/g, "-")}.json`;
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log(`\nresult written → ${outFile}`);
