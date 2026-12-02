// applyMmr must pick exactly what the original pairwise implementation picked,
// while doing O(k·n·d) work instead of O(k²·n·d).
import { describe, expect, test } from "bun:test";
import { applyMmr, type RankedItem } from "../src/rank.ts";

/** The previous implementation, kept verbatim as the reference. */
function referenceMmr<T extends RankedItem>(items: T[], lambda: number, k: number): T[] {
  const cosine = (a: number[], b: number[]) => {
    let d = 0, na = 0, nb = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    if (na === 0 || nb === 0) return 0;
    return d / (Math.sqrt(na) * Math.sqrt(nb));
  };
  if (lambda >= 1 || items.length <= 1) return items.slice(0, k);
  const withVec = items.filter((x) => x.embeddingSmall && x.embeddingSmall.length > 0);
  const noVec = items.filter((x) => !x.embeddingSmall || x.embeddingSmall.length === 0);
  if (withVec.length === 0) return items.slice(0, k);
  const maxScore = Math.max(...withVec.map((x) => x.score)) || 1;
  const selected: T[] = [];
  const pool = [...withVec];
  while (selected.length < k && pool.length > 0) {
    let bestIdx = 0, bestMmr = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const rel = pool[i].score / maxScore;
      let div = 0;
      for (const s of selected) { const sim = cosine(pool[i].embeddingSmall!, s.embeddingSmall!); if (sim > div) div = sim; }
      const mmr = lambda * rel - (1 - lambda) * div;
      if (mmr > bestMmr) { bestMmr = mmr; bestIdx = i; }
    }
    selected.push(pool.splice(bestIdx, 1)[0]);
  }
  const out: T[] = [];
  let si = 0, ni = 0;
  while (out.length < k && (si < selected.length || ni < noVec.length)) {
    const s = selected[si], n = noVec[ni];
    if (!s) { out.push(n!); ni++; } else if (!n) { out.push(s); si++; }
    else if ((n.score ?? 0) > (s.score ?? 0)) { out.push(n); ni++; } else { out.push(s); si++; }
  }
  return out;
}

function rng(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
}

function makeItems(n: number, dim: number, seed: number): RankedItem[] {
  const r = rng(seed);
  const base = Array.from({ length: 8 }, () => Array.from({ length: dim }, () => r() - 0.5));
  return Array.from({ length: n }, (_, i) => {
    const item: RankedItem = { kind: "memory", id: `m${i}`, content: `c${i}`, score: 1 - i / n + r() * 0.05 };
    if (i % 17 === 5) return item; // no vector (FTS-only hit)
    if (i % 23 === 7) item.embeddingSmall = new Array(dim).fill(0); // zero vector
    else if (i % 11 === 3 && i > 0) item.embeddingSmall = [...base[i % 8]]; // exact duplicates
    else item.embeddingSmall = base[i % 8].map((x) => x + (r() - 0.5) * 0.6); // clustered
    return item;
  }).sort((a, b) => b.score - a.score);
}

describe("applyMmr", () => {
  for (const [n, dim, k, lambda, seed] of [
    [5, 4, 3, 0.6, 1], [60, 32, 20, 0.6, 2], [300, 64, 200, 0.6, 3],
    [120, 16, 40, 0.0, 4], [120, 16, 40, 0.95, 5], [50, 8, 100, 0.3, 6],
  ] as const) {
    test(`matches the pairwise reference (n=${n}, k=${k}, lambda=${lambda})`, () => {
      const items = makeItems(n, dim, seed);
      expect(applyMmr(items, lambda, k).map((x) => x.id)).toEqual(referenceMmr(items, lambda, k).map((x) => x.id));
    });
  }

  test("near-ties resolve as in the pairwise reference (scaled copies, equal scores)", () => {
    // Scaled copies have cosine 1 up to rounding; equal scores make every pick a near-tie.
    const r = rng(77);
    const base = Array.from({ length: 6 }, () => Array.from({ length: 48 }, () => r() - 0.5));
    const items: RankedItem[] = Array.from({ length: 180 }, (_, i) => ({
      kind: "memory" as const, id: `t${i}`, content: `c${i}`, score: 0.5,
      embeddingSmall: base[i % 6].map((x) => x * (1 + (i % 7) / 3)),
    }));
    for (const lambda of [0.2, 0.6]) {
      expect(applyMmr(items, lambda, 120).map((x) => x.id)).toEqual(referenceMmr(items, lambda, 120).map((x) => x.id));
    }
  });

  test("lambda 1 keeps the input order", () => {
    const items = makeItems(30, 8, 9);
    expect(applyMmr(items, 1, 10).map((x) => x.id)).toEqual(items.slice(0, 10).map((x) => x.id));
  });

  test("k=200 over 400 candidates of 1024 dimensions stays fast", () => {
    const items = makeItems(400, 1024, 10);
    const t0 = performance.now();
    applyMmr(items, 0.6, 200);
    expect(performance.now() - t0).toBeLessThan(2000); // the pairwise version took several seconds
  });
});
