// src/metrics.ts — in-process Prometheus registry, no external dependencies.
// Exports labeled counters and histograms and a text-format render().

type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  return keys.map((k) => `${k}=${labels[k]}`).join(",");
}

function renderLabels(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  const parts = keys.map((k) => `${k}="${escape(labels[k])}"`);
  return `{${parts.join(",")}}`;
}

function escape(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

class Counter {
  private values = new Map<string, { labels: Labels; n: number }>();
  constructor(public name: string, public help: string) {}
  inc(labels: Labels = {}, delta = 1): void {
    const k = labelKey(labels);
    const cur = this.values.get(k);
    if (cur) cur.n += delta;
    else this.values.set(k, { labels, n: delta });
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const { labels, n } of this.values.values()) {
        lines.push(`${this.name}${renderLabels(labels)} ${n}`);
      }
    }
    return lines.join("\n");
  }
}

class Gauge {
  private values = new Map<string, { labels: Labels; n: number }>();
  constructor(public name: string, public help: string) {}
  set(labels: Labels, n: number): void {
    this.values.set(labelKey(labels), { labels, n });
  }
  inc(labels: Labels = {}, delta = 1): void {
    const k = labelKey(labels);
    const cur = this.values.get(k);
    if (cur) cur.n += delta;
    else this.values.set(k, { labels, n: delta });
  }
  dec(labels: Labels = {}, delta = 1): void {
    this.inc(labels, -delta);
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const { labels, n } of this.values.values()) {
        lines.push(`${this.name}${renderLabels(labels)} ${n}`);
      }
    }
    return lines.join("\n");
  }
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

class Histogram {
  private buckets: number[];
  private series = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();
  constructor(public name: string, public help: string, buckets?: number[]) {
    this.buckets = buckets ?? DEFAULT_BUCKETS;
  }
  observe(labels: Labels, valueSeconds: number): void {
    const k = labelKey(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { labels, counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(k, s);
    }
    s.sum += valueSeconds;
    s.count += 1;
    for (let i = 0; i < this.buckets.length; i++) {
      if (valueSeconds <= this.buckets[i]) s.counts[i] += 1;
    }
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      let cum = 0;
      for (let i = 0; i < this.buckets.length; i++) {
        cum += s.counts[i];
        const lbl = renderLabels({ ...s.labels, le: String(this.buckets[i]) });
        lines.push(`${this.name}_bucket${lbl} ${cum}`);
      }
      const lblInf = renderLabels({ ...s.labels, le: "+Inf" });
      lines.push(`${this.name}_bucket${lblInf} ${s.count}`);
      lines.push(`${this.name}_sum${renderLabels(s.labels)} ${s.sum}`);
      lines.push(`${this.name}_count${renderLabels(s.labels)} ${s.count}`);
    }
    return lines.join("\n");
  }
}

class Registry {
  private items: Array<Counter | Gauge | Histogram> = [];
  register<T extends Counter | Gauge | Histogram>(m: T): T {
    this.items.push(m);
    return m;
  }
  render(): string {
    return this.items.map((m) => m.render()).join("\n") + "\n";
  }
}

export const registry = new Registry();

// --- pre-registered metrics -----------------------------------------------

export const httpRequests = registry.register(
  new Counter("memhub_http_requests_total", "HTTP requests served"),
);
export const httpDuration = registry.register(
  new Histogram("memhub_http_request_duration_seconds", "HTTP request duration"),
);

export const searchDuration = registry.register(
  new Histogram("memhub_search_duration_seconds", "Search pipeline duration by stage"),
);
export const searchDegraded = registry.register(
  new Counter("memhub_search_degraded_total", "Searches that ran without semantic vector"),
);

export const vectorSearchDuration = registry.register(
  new Histogram("memhub_vector_search_duration_seconds", "Vector recall duration by backend and kind"),
);
export const vectorSearchResults = registry.register(
  new Counter("memhub_vector_search_results_total", "Vector recall results by backend and kind"),
);
export const vectorFallback = registry.register(
  new Counter("memhub_vector_fallback_total", "Vector backend fallbacks"),
);

export const embedRequests = registry.register(
  new Counter("memhub_embed_requests_total", "Embedding calls"),
);
export const embedTokens = registry.register(
  new Counter("memhub_embed_tokens_total", "Tokens consumed by embedding calls"),
);
export const embedDuration = registry.register(
  new Histogram("memhub_embed_duration_seconds", "Embedding call duration"),
);

export const rerankRequests = registry.register(
  new Counter("memhub_rerank_requests_total", "Rerank calls"),
);
export const rerankDuration = registry.register(
  new Histogram("memhub_rerank_duration_seconds", "Rerank call duration"),
);

export const memoryCreate = registry.register(
  new Counter("memhub_memory_create_total", "Memory create attempts by result"),
);

// helper to measure duration
export async function timed<T>(
  hist: Histogram,
  labels: Labels,
  fn: () => Promise<T>,
): Promise<T> {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    hist.observe(labels, (performance.now() - t0) / 1000);
  }
}

// normalizes pathname → route pattern (low cardinality)
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
export function routePattern(pathname: string): string {
  return pathname.replace(UUID_RE, ":id");
}
