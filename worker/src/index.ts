// src/index.ts — worker loop with timeouts, heartbeat, reaper and fairness
import { sql, env } from "./db.ts";
import { extractText } from "./jobs/extract-text.ts";
import { classify } from "./jobs/classify.ts";
import { chunk } from "./jobs/chunk.ts";
import { embedChunks } from "./jobs/embed-chunks.ts";
import { embedDoc } from "./jobs/embed-doc.ts";
import { extractFacts } from "./jobs/extract-facts.ts";
import { autoLink } from "./jobs/auto-link.ts";
import { summarizeConversation } from "./jobs/summarize-conversation.ts";
import { extractMemoriesFromTurns } from "./jobs/extract-memories-from-turns.ts";
import { reembed } from "./jobs/reembed.ts";
import { decay } from "./jobs/decay.ts";
import { classifyMemory } from "./jobs/classify-memory.ts";
import { detectConflict } from "./jobs/detect-conflict.ts";
import { syncQdrant } from "./jobs/sync-qdrant.ts";
import { extractEntitiesFromMemories } from "./jobs/extract-entities-from-memories.ts";
import { buildDailySummaries, buildTopicSummaries } from "./jobs/build-hierarchical-summaries.ts";
import { buildNewEpisodes } from "./jobs/build-episodes.ts";
import { purgeRetired } from "./jobs/purge-retired.ts";
import { clusterTopics } from "./jobs/cluster-topics.ts";
import { synthesizeCluster } from "./jobs/synthesize-cluster.ts";
import { detectConflictsBatch } from "./jobs/detect-conflicts-batch.ts";
import {
  renderMetrics,
  workerJobs,
  workerJobDuration,
  workerActive,
} from "./metrics.ts";
import { traceJob } from "./tracing.ts";

type Handler = (tx: any, payload: any) => Promise<unknown>;

interface HandlerSpec {
  fn: Handler;
  // Maximum time the worker waits for one attempt (ms). When it expires the
  // worker stops waiting (Promise.race) and the job goes back to pending with
  // exponential backoff; the handler itself is NOT cancelled and may keep
  // running and writing while a retry starts, so handlers must tolerate being
  // run twice (idempotent writes, ON CONFLICT, claim checks).
  timeoutMs: number;
}

const HANDLERS: Record<string, HandlerSpec> = {
  extract_text: { fn: extractText, timeoutMs: 5 * 60_000 },
  classify: { fn: classify, timeoutMs: 5 * 60_000 },
  chunk: { fn: chunk, timeoutMs: 5 * 60_000 },
  embed_chunks: { fn: embedChunks, timeoutMs: 30 * 60_000 },
  embed_doc: { fn: embedDoc, timeoutMs: 5 * 60_000 },
  extract_facts: { fn: extractFacts, timeoutMs: 10 * 60_000 },
  auto_link: { fn: autoLink, timeoutMs: 5 * 60_000 },
  summarize_conversation: { fn: summarizeConversation, timeoutMs: 5 * 60_000 },
  extract_memories_from_turns: { fn: extractMemoriesFromTurns, timeoutMs: 10 * 60_000 },
  // reembed self-chains in small batches from reembed.ts.
  reembed: { fn: reembed, timeoutMs: 15 * 60_000 },
  // decay (TTL/housekeeping) self-chains every 24h.
  decay: { fn: decay, timeoutMs: 5 * 60_000 },
  classify_memory: { fn: classifyMemory, timeoutMs: 5 * 60_000 },
  detect_conflict: { fn: detectConflict, timeoutMs: 5 * 60_000 },
  sync_qdrant: { fn: syncQdrant, timeoutMs: 5 * 60_000 },
  extract_entities: { fn: extractEntitiesFromMemories, timeoutMs: 10 * 60_000 },
  build_daily_summaries: { fn: buildDailySummaries, timeoutMs: 5 * 60_000 },
  build_topic_summaries: { fn: buildTopicSummaries, timeoutMs: 10 * 60_000 },
  build_episodes: { fn: buildNewEpisodes, timeoutMs: 5 * 60_000 },
  purge_retired: { fn: purgeRetired, timeoutMs: 5 * 60_000 },
  cluster_topics: { fn: clusterTopics, timeoutMs: 45 * 60_000 },
  synthesize_cluster: { fn: synthesizeCluster, timeoutMs: 10 * 60_000 },
  detect_conflicts_batch: { fn: detectConflictsBatch, timeoutMs: 10 * 60_000 },
};

// --- Fairness: long-bound jobs must not hog ALL the slots ------------------
const LONG_KINDS = new Set<string>([
  "reembed",
  "embed_chunks",
  "extract_memories_from_turns",
  "extract_facts",
  "cluster_topics",
  "synthesize_cluster",
  "detect_conflicts_batch",
  "detect_conflict",
]);
let runningLong = 0;

const HEARTBEAT_INTERVAL_MS = 15_000;
const REAPER_INTERVAL_MS = 60_000;
const REAPER_STALE_MS = 30 * 60_000;

function normalizePayload(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

async function pickAndRunOne(): Promise<boolean> {
  // If all the other slots are already on long jobs, this slot is reserved
  // and ONLY takes a short kind. Prevents starvation of extract_text/classify.
  const reserveShortSlot = runningLong >= env.concurrency - 1 && env.concurrency > 1;

  const picked = await sql.begin(async (tx) => {
    const rows = reserveShortSlot
      ? await tx<
          Array<{ id: string; kind: string; payload: unknown; attempts: number; max_attempts: number }>
        >`
          SELECT id, kind::text, payload, attempts, max_attempts FROM ingestion_jobs
          WHERE status = 'pending' AND scheduled_at <= now()
            AND kind::text NOT IN (
              'reembed','embed_chunks','extract_memories_from_turns','extract_facts',
              'cluster_topics','synthesize_cluster','detect_conflicts_batch','detect_conflict'
            )
          ORDER BY id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        `
      : await tx<
          Array<{ id: string; kind: string; payload: unknown; attempts: number; max_attempts: number }>
        >`
          SELECT id, kind::text, payload, attempts, max_attempts FROM ingestion_jobs
          WHERE status = 'pending' AND scheduled_at <= now()
          ORDER BY id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        `;
    if (rows.length === 0) return null;
    const j = rows[0];
    await tx`
      UPDATE ingestion_jobs
      SET status = 'running', started_at = now(), heartbeat_at = now(),
          attempts = attempts + 1, worker_id = ${env.workerId}
      WHERE id = ${j.id}
    `;
    return j;
  });
  if (!picked) return false;

  const payload = normalizePayload(picked.payload);
  const spec = HANDLERS[picked.kind];

  if (!spec) {
    await sql`
      UPDATE ingestion_jobs SET status = 'failed', finished_at = now(),
        error = ${`unknown kind: ${picked.kind}`}
      WHERE id = ${picked.id}
    `;
    return true;
  }

  const isLong = LONG_KINDS.has(picked.kind);
  if (isLong) runningLong += 1;
  workerActive.inc({ kind: picked.kind });
  const tJob = performance.now();

  // Periodic heartbeat while the handler runs.
  const heartbeat = setInterval(() => {
    void sql`UPDATE ingestion_jobs SET heartbeat_at = now() WHERE id = ${picked.id}`.catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);

  // Hard timeout per kind.
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`handler timeout after ${spec.timeoutMs}ms`)),
      spec.timeoutMs,
    );
  });

  try {
    // Do not wrap handlers in sql.begin: LLM jobs hold the connection for minutes,
    // exhaust the pool, and starve heartbeats / other slots.
    await Promise.race([
      traceJob(picked.kind, picked.id, () => spec.fn(sql, payload)),
      timeoutPromise,
    ]);
    await sql`UPDATE ingestion_jobs SET status = 'done', finished_at = now() WHERE id = ${picked.id}`;
    workerJobs.inc({ kind: picked.kind, status: "done" });
  } catch (e) {
    const err = (e as Error).message;
    console.error(`[worker] job ${picked.id} (${picked.kind}) failed: ${err}`);
    const willRetry = picked.attempts + 1 < picked.max_attempts;
    if (willRetry) {
      const backoffMins = Math.min(2 ** (picked.attempts + 1), 60);
      await sql`
        UPDATE ingestion_jobs SET status = 'pending',
          scheduled_at = now() + (${backoffMins} || ' minutes')::interval,
          error = ${err}
        WHERE id = ${picked.id}
      `;
      workerJobs.inc({ kind: picked.kind, status: "retry" });
    } else {
      await sql`
        UPDATE ingestion_jobs SET status = 'failed', finished_at = now(), error = ${err}
        WHERE id = ${picked.id}
      `;
      const docPayload = payload as { document_id?: string } | null;
      if (docPayload?.document_id) {
        await sql`UPDATE documents SET status = 'failed', error = ${err} WHERE id = ${docPayload.document_id}`;
      }
      workerJobs.inc({ kind: picked.kind, status: "failed" });
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    clearInterval(heartbeat);
    if (isLong) runningLong = Math.max(0, runningLong - 1);
    workerActive.dec({ kind: picked.kind });
    workerJobDuration.observe({ kind: picked.kind }, (performance.now() - tJob) / 1000);
  }
  return true;
}

// --- Reaper: reopens running jobs without a fresh heartbeat ----------------
async function reaperTick(): Promise<void> {
  try {
    const reaped = await sql<Array<{ id: string }>>`
      UPDATE ingestion_jobs
      SET status = 'pending',
          scheduled_at = now(),
          error = COALESCE(error,'') || ' [reaped: stale running]'
      WHERE status = 'running'
        AND COALESCE(heartbeat_at, started_at) < now() - (${REAPER_STALE_MS} || ' milliseconds')::interval
      RETURNING id::text
    `;
    if (reaped.length > 0) {
      console.warn(
        `[worker] reaper requeued ${reaped.length} stale jobs: ${reaped.map((r) => r.id).join(",")}`,
      );
    }
  } catch (e) {
    console.error("[worker] reaper error:", (e as Error).message);
  }
}

async function loop() {
  console.log(
    `[worker] ${env.workerId} starting (concurrency=${env.concurrency}, reaper=${REAPER_INTERVAL_MS / 1000}s)`,
  );

  // Minimal HTTP server for /metrics and /healthz.
  Bun.serve({
    port: env.metricsPort,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/metrics") {
        return new Response(renderMetrics(), {
          headers: { "content-type": "text/plain; version=0.0.4" },
        });
      }
      if (u.pathname === "/healthz") {
        return new Response(JSON.stringify({ ok: true, worker_id: env.workerId }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  console.log(`[worker] metrics listening on :${env.metricsPort}`);

  async function enqueuePeriodic(): Promise<void> {
    // cluster_topics is expensive and destructive — only via cron/manual, not the 20m poller.
    const kinds = ["extract_entities", "build_topic_summaries", "detect_conflicts_batch"] as const;
    for (const kind of kinds) {
      await sql`
        INSERT INTO ingestion_jobs (kind, payload)
        SELECT ${kind}::job_kind, '{}'::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM ingestion_jobs
          WHERE kind = ${kind}::job_kind AND status IN ('pending', 'running')
        )
      `;
    }
  }
  setInterval(() => void enqueuePeriodic().catch((e) => console.warn("[periodic]", e)), 20 * 60_000);
  void enqueuePeriodic().catch((e) => console.warn("[periodic]", e));


  setInterval(() => void traceJob("reaper", "reaper-tick", reaperTick), REAPER_INTERVAL_MS);
  await traceJob("reaper", "reaper-tick", reaperTick);

  console.log("[worker] entering poll loop");
  while (true) {
    const slots: Promise<boolean>[] = [];
    for (let i = 0; i < env.concurrency; i++) slots.push(pickAndRunOne());
    const results = await Promise.all(slots);
    const any = results.some((r) => r);
    if (!any) {
      await new Promise((res) => setTimeout(res, env.pollIntervalMs));
    } else {
      console.log(`[worker] ran ${results.filter(Boolean).length} job(s)`);
    }
  }
}

loop().catch((e) => {
  console.error("[worker] fatal:", e);
  process.exit(1);
});
