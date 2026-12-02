// scripts/fake-embed-server.ts — deterministic, dependency-free stand-in for an
// OpenAI-compatible /v1/embeddings endpoint. DEV/CI ONLY.
//
// Each text becomes a hashed bag of words (plus character trigrams), L2
// normalised, so texts sharing words get similar vectors. This exercises the
// whole ingestion and retrieval pipeline without a model; retrieval quality is
// lexical, not semantic. Never use it for real data.
//
//   bun run scripts/fake-embed-server.ts        # listens on :11435
//   FAKE_EMBED_DIM=4096 FAKE_EMBED_PORT=11435
const DIM = parseInt(process.env.FAKE_EMBED_DIM ?? "4096", 10);
const PORT = parseInt(process.env.FAKE_EMBED_PORT ?? "11435", 10);

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function embed(text: string, dim = DIM): number[] {
  const v = new Float64Array(dim);
  const words = text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[a-z0-9]+/g) ?? [];
  const add = (feature: string, weight: number) => {
    const h = fnv1a(feature);
    // Matryoshka-friendly: the first 1024 dims carry the same signal, so the
    // halfvec(1024) recall stage behaves like the full vector.
    v[h % Math.min(1024, dim)] += (h & 1 ? 1 : -1) * weight;
    v[h % dim] += (h & 2 ? 1 : -1) * weight;
  };
  for (const w of words) {
    add("w:" + w, 1);
    if (w.length > 4) add("w:" + w.slice(0, 5), 0.5); // crude stemming
    for (let i = 0; i + 3 <= w.length; i++) add("t:" + w.slice(i, i + 3), 0.2);
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  if (norm === 1 && words.length === 0) v[0] = 1;
  return Array.from(v, (x) => x / norm);
}

if (import.meta.main) {
  Bun.serve({
    port: PORT,
    hostname: "0.0.0.0",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return Response.json({ ok: true, dim: DIM });
      if (req.method !== "POST" || !url.pathname.endsWith("/embeddings")) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      let body: { input?: string | string[]; model?: string };
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ""];
      return Response.json({
        object: "list",
        model: body.model ?? "fake-embed",
        data: inputs.map((t, index) => ({ object: "embedding", index, embedding: embed(String(t)) })),
        usage: { prompt_tokens: 0, total_tokens: 0 },
      });
    },
  });
  console.log(`[fake-embed] listening on :${PORT} dim=${DIM} (dev/CI only)`);
}
