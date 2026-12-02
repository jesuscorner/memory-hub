// src/qdrant.ts — Qdrant write/sync client for the worker.
import { env } from "./db.ts";

export interface QdrantPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

const ensured = new Set<string>();

function headers(): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (env.qdrantApiKey) h["api-key"] = env.qdrantApiKey;
  return h;
}

async function qdrantFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${env.qdrantUrl}${path}`, {
    ...init,
    headers: { ...headers(), ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(60_000),
  });
}

export async function ensureCollection(collection: string): Promise<void> {
  if (ensured.has(collection)) return;
  const get = await qdrantFetch(`/collections/${encodeURIComponent(collection)}`);
  if (get.ok) {
    ensured.add(collection);
    return;
  }
  if (get.status !== 404) {
    throw new Error(`qdrant collection check ${get.status}: ${await get.text().catch(() => "")}`);
  }
  const put = await qdrantFetch(`/collections/${encodeURIComponent(collection)}`, {
    method: "PUT",
    body: JSON.stringify({ vectors: { size: env.embedDim, distance: "Cosine" } }),
  });
  if (put.status === 409) {
    ensured.add(collection);
    return;
  }
  if (!put.ok) {
    throw new Error(`qdrant create collection ${put.status}: ${await put.text().catch(() => "")}`);
  }
  ensured.add(collection);
}

export async function upsertPoints(collection: string, points: QdrantPoint[]): Promise<void> {
  if (points.length === 0) return;
  await ensureCollection(collection);
  const r = await qdrantFetch(`/collections/${encodeURIComponent(collection)}/points?wait=true`, {
    method: "PUT",
    body: JSON.stringify({ points }),
  });
  if (!r.ok) {
    throw new Error(`qdrant upsert ${r.status}: ${await r.text().catch(() => "")}`);
  }
}

export async function deletePoint(collection: string, id: string): Promise<void> {
  await ensureCollection(collection);
  const r = await qdrantFetch(`/collections/${encodeURIComponent(collection)}/points/delete?wait=true`, {
    method: "POST",
    body: JSON.stringify({ points: [id] }),
  });
  if (!r.ok) {
    throw new Error(`qdrant delete ${r.status}: ${await r.text().catch(() => "")}`);
  }
}

export function parseVector(s: string): number[] {
  // pgvector::text is a JSON-compatible array: [0.1,0.2,...]
  const v = JSON.parse(s) as number[];
  if (!Array.isArray(v)) throw new Error("invalid vector text");
  return v;
}

export function compactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v === undefined || v === null) continue;
    out[k] = v;
  }
  return out;
}
