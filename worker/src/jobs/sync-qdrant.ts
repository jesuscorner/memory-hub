// src/jobs/sync-qdrant.ts — mirrors canonical Postgres embeddings into Qdrant.
import type postgres from "postgres";
import { env } from "../db.ts";
import { compactPayload, deletePoint, parseVector, upsertPoints } from "../qdrant.ts";
import { qdrantSync, qdrantSyncDuration, qdrantUnsynced } from "../metrics.ts";

type Payload =
  | { kind: "memory"; id: string; op?: "upsert" | "delete" }
  | { kind: "chunk"; id: string; op?: "upsert" | "delete" };

function epochSeconds(v: string | Date | null): number | undefined {
  if (!v) return undefined;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

async function refreshUnsyncedGauge(tx: postgres.TransactionSql) {
  const rows = await tx<Array<{ kind: string; n: number }>>`
    SELECT 'memory'::text AS kind, count(*)::int AS n FROM memory_embeddings WHERE qdrant_synced_at IS NULL
    UNION ALL
    SELECT 'chunk'::text AS kind, count(*)::int AS n FROM document_chunk_embeddings WHERE qdrant_synced_at IS NULL
  `;
  for (const r of rows) qdrantUnsynced.set({ kind: r.kind }, r.n);
}

export async function syncQdrant(tx: postgres.TransactionSql, payload: Payload) {
  const t0 = performance.now();
  const op = payload.op ?? "upsert";
  if (!env.qdrantSyncEnabled) {
    qdrantSync.inc({ kind: payload.kind, result: "skipped" });
    await refreshUnsyncedGauge(tx).catch(() => {});
    return;
  }

  try {
    if (payload.kind === "memory") {
      if (op === "delete") {
        await deletePoint(env.qdrantCollectionMemories, payload.id);
        qdrantSync.inc({ kind: "memory", result: "deleted" });
        return;
      }
      const rows = await tx<
        Array<{
          id: string;
          tenant_id: string;
          workspace_id: string;
          status: string;
          scope: string;
          type: string;
          category: string | null;
          memory_class: string;
          origin: string;
          project_id: string | null;
          session_id: string | null;
          importance: number;
          confidence: number;
          pinned: boolean;
          created_at: string;
          tags: string[] | null;
          embedding: string;
        }>
      >`
        SELECT m.id::text, m.tenant_id, m.workspace_id, m.status::text, m.scope::text,
               m.type, m.category, m.memory_class::text, m.origin::text,
               m.project_id, m.session_id, m.importance, m.confidence, m.pinned,
               m.created_at::text, e.embedding::text AS embedding,
               (SELECT array_agg(t.tag) FROM memory_tags t WHERE t.memory_id = m.id) AS tags
        FROM memories m
        JOIN memory_embeddings e ON e.memory_id = m.id
        WHERE m.id = ${payload.id}
      `;
      if (rows.length === 0) {
        await deletePoint(env.qdrantCollectionMemories, payload.id).catch(() => {});
        qdrantSync.inc({ kind: "memory", result: "missing" });
        return;
      }
      const m = rows[0];
      await upsertPoints(env.qdrantCollectionMemories, [
        {
          id: m.id,
          vector: parseVector(m.embedding),
          payload: compactPayload({
            kind: "memory",
            tenant_id: m.tenant_id,
            workspace_id: m.workspace_id,
            status: m.status,
            scope: m.scope,
            type: m.type,
            category: m.category,
            memory_class: m.memory_class,
            origin: m.origin,
            project_id: m.project_id,
            session_id: m.session_id,
            importance: m.importance,
            confidence: m.confidence,
            pinned: m.pinned,
            tags: m.tags ?? [],
            created_at_epoch: epochSeconds(m.created_at),
          }),
        },
      ]);
      await tx`
        UPDATE memory_embeddings
        SET qdrant_synced_at = now(), qdrant_point_id = ${m.id}, qdrant_sync_error = NULL
        WHERE memory_id = ${m.id}
      `;
      qdrantSync.inc({ kind: "memory", result: "ok" });
    } else {
      if (op === "delete") {
        await deletePoint(env.qdrantCollectionChunks, payload.id);
        qdrantSync.inc({ kind: "chunk", result: "deleted" });
        return;
      }
      const rows = await tx<
        Array<{
          id: string;
          tenant_id: string;
          workspace_id: string;
          document_id: string;
          chunk_index: number;
          created_at: string;
          embedding: string;
        }>
      >`
        SELECT c.id::text, d.tenant_id, d.workspace_id, d.id::text AS document_id,
               c.chunk_index, d.created_at::text,
               e.embedding::text AS embedding
        FROM document_chunks c
        JOIN documents d ON d.id = c.document_id
        JOIN document_chunk_embeddings e ON e.chunk_id = c.id
        WHERE c.id = ${payload.id}
          AND d.deleted_at IS NULL
      `;
      if (rows.length === 0) {
        await deletePoint(env.qdrantCollectionChunks, payload.id).catch(() => {});
        qdrantSync.inc({ kind: "chunk", result: "missing" });
        return;
      }
      const c = rows[0];
      await upsertPoints(env.qdrantCollectionChunks, [
        {
          id: c.id,
          vector: parseVector(c.embedding),
          payload: compactPayload({
            kind: "chunk",
            tenant_id: c.tenant_id,
            workspace_id: c.workspace_id,
            document_id: c.document_id,
            chunk_index: c.chunk_index,
            created_at_epoch: epochSeconds(c.created_at),
          }),
        },
      ]);
      await tx`
        UPDATE document_chunk_embeddings
        SET qdrant_synced_at = now(), qdrant_point_id = ${c.id}, qdrant_sync_error = NULL
        WHERE chunk_id = ${c.id}
      `;
      qdrantSync.inc({ kind: "chunk", result: "ok" });
    }
  } catch (e) {
    const msg = (e as Error).message;
    qdrantSync.inc({ kind: payload.kind, result: "error" });
    if (payload.kind === "memory") {
      await tx`UPDATE memory_embeddings SET qdrant_sync_error = ${msg} WHERE memory_id = ${payload.id}`.catch(() => {});
    } else {
      await tx`UPDATE document_chunk_embeddings SET qdrant_sync_error = ${msg} WHERE chunk_id = ${payload.id}`.catch(() => {});
    }
    throw e;
  } finally {
    qdrantSyncDuration.observe({ kind: payload.kind, op }, (performance.now() - t0) / 1000);
    await refreshUnsyncedGauge(tx).catch(() => {});
  }
}
