// src/rank.ts — ranking helpers shared by /search, /memories/search and /context/pack.

export interface RankedItem {
  kind: "memory" | "chunk";
  id: string;
  content: string;
  score: number;
  document_id?: string;
  filename?: string;
  chunk_index?: number;
  created_at?: string;
  pinned?: boolean;
  content_hash?: string;
  ftsRank?: number;
  vecSim?: number;
  snippet?: string;
  embeddingSmall?: number[]; // materialized halfvec(1024) for MMR
  confidence?: number;
  importance?: number;
  truthStatus?: string;
  positiveFeedback?: number;
  negativeFeedback?: number;
  staleFeedback?: number;
  observedAt?: string;
  validFrom?: string | null;
  validUntil?: string | null;
  sourceAuthority?: number;
  entityBoost?: number;
  matchedEntities?: string[];
}

export interface FuseOpts {
  k: number;
  wFts?: number; // FTS fusion weight (default 0.5)
  wVec?: number; // vector fusion weight (default 0.5)
  rrfK?: number; // RRF constant (default 60)
}

/**
 * Weighted Reciprocal Rank Fusion. Each list arrives sorted (best first).
 * Keeps the best "base record" of the item (whichever appears first in any list).
 */
export function fuseRRF<T extends RankedItem>(fts: T[], vec: T[], opts: FuseOpts): T[] {
  const rrfK = opts.rrfK ?? 60;
  const wFts = opts.wFts ?? 0.5;
  const wVec = opts.wVec ?? 0.5;
  const m = new Map<string, T>();
  fts.forEach((r, i) => {
    const s = wFts * (1 / (rrfK + i + 1));
    m.set(r.id, { ...r, score: s });
  });
  vec.forEach((r, i) => {
    const s = wVec * (1 / (rrfK + i + 1));
    const p = m.get(r.id);
    if (p) {
      p.score += s;
      if (r.vecSim !== undefined) p.vecSim = r.vecSim;
      if (!p.embeddingSmall && r.embeddingSmall) p.embeddingSmall = r.embeddingSmall;
    } else {
      m.set(r.id, { ...r, score: s });
    }
  });
  return Array.from(m.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.k);
}

/**
 * Applies exponential decay by age. score *= 0.5^(ageDays/halfLife).
 * If there is no created_at, the item is left untouched.
 */
export function applyRecencyDecay<T extends RankedItem>(
  items: T[],
  halfLifeDays: number,
  now: Date = new Date(),
): T[] {
  if (!halfLifeDays || halfLifeDays <= 0) return items;
  const nowMs = now.getTime();
  return items
    .map((it) => {
      if (!it.created_at) return it;
      const t = new Date(it.created_at).getTime();
      if (!Number.isFinite(t)) return it;
      const ageDays = Math.max(0, (nowMs - t) / 86400000);
      const factor = Math.pow(0.5, ageDays / halfLifeDays);
      return { ...it, score: it.score * factor };
    })
    .sort((a, b) => b.score - a.score);
}

export function applyPinnedFirst<T extends RankedItem>(items: T[]): T[] {
  const pinned = items.filter((x) => x.pinned);
  const rest = items.filter((x) => !x.pinned);
  return [...pinned, ...rest];
}

export function applyMinScore<T extends RankedItem>(items: T[], min: number | undefined): T[] {
  if (min === undefined || min === null) return items;
  return items.filter((x) => x.score >= min);
}

/** Euclidean norm, accumulated in index order (the order matters for bit-identical results). */
function norm(v: number[]): number {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  return Math.sqrt(n);
}

function dot(a: number[], b: number[]): number {
  let d = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) d += a[i] * b[i];
  return d;
}

/**
 * Greedy MMR. lambda=1 keeps the original order (relevance); lambda=0 maximizes diversity.
 * Requires `embeddingSmall` on each item; items without a vector are placed at the end
 * preserving their input order.
 *
 * Each candidate keeps its highest similarity to the items selected so far, updated only
 * against the newest pick, and each norm is computed once: O(k·n·d) instead of
 * recomputing every pair at every step (O(k²·n·d)), which took seconds at k=200.
 * Cosine is still dot / (|a|·|b|) on the raw vectors, so picks are bit-identical to the
 * pairwise version (vectors of one embedding column share their length).
 */
export function applyMmr<T extends RankedItem>(items: T[], lambda: number, k: number): T[] {
  if (lambda >= 1 || items.length <= 1) return items.slice(0, k);
  const withVec = items.filter((x) => x.embeddingSmall && x.embeddingSmall.length > 0);
  const noVec = items.filter((x) => !x.embeddingSmall || x.embeddingSmall.length === 0);
  if (withVec.length === 0) return items.slice(0, k);
  // relevance is already implicit in the current order; we use the score as a proxy.
  const maxScore = Math.max(...withVec.map((x) => x.score)) || 1;
  const norms = withVec.map((x) => norm(x.embeddingSmall!));
  const maxSim = new Float64Array(withVec.length); // 0 until something similar is selected
  const pool = withVec.map((_, i) => i); // candidate indices, in input order
  const selected: T[] = [];
  while (selected.length < k && pool.length > 0) {
    let bestPos = 0;
    let bestMmr = -Infinity;
    for (let p = 0; p < pool.length; p++) {
      const i = pool[p];
      const mmr = lambda * (withVec[i].score / maxScore) - (1 - lambda) * maxSim[i];
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestPos = p;
      }
    }
    const picked = pool.splice(bestPos, 1)[0];
    selected.push(withVec[picked]);
    const pickedNorm = norms[picked];
    if (pickedNorm !== 0) {
      const pickedVec = withVec[picked].embeddingSmall!;
      for (const i of pool) {
        if (norms[i] === 0) continue; // cosine with a zero vector is 0
        const sim = dot(withVec[i].embeddingSmall!, pickedVec) / (norms[i] * pickedNorm);
        if (sim > maxSim[i]) maxSim[i] = sim;
      }
    }
  }
  // Re-interleave items without a vector by score instead of appending them at the end,
  // so an FTS-only item (no embedding yet) is not always left out of the top-k.
  const merged2: T[] = [];
  let si = 0;
  let ni = 0;
  while (merged2.length < k && (si < selected.length || ni < noVec.length)) {
    const s = selected[si];
    const n = noVec[ni];
    if (!s) { merged2.push(n!); ni++; }
    else if (!n) { merged2.push(s); si++; }
    else if ((n.score ?? 0) > (s.score ?? 0)) { merged2.push(n); ni++; }
    else { merged2.push(s); si++; }
  }
  return merged2;
}

/** Estimates tokens OpenAI-style: ~4 chars per token. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
