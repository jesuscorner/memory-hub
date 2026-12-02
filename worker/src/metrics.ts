// src/metrics.ts — Prometheus registry for the worker.
type Labels = Record<string, string>;

function labelKey(l: Labels): string {
  const ks = Object.keys(l).sort();
  return ks.map((k) => `${k}=${l[k]}`).join(",");
}
function renderLabels(l: Labels): string {
  const ks = Object.keys(l).sort();
  if (ks.length === 0) return "";
  return `{${ks.map((k) => `${k}="${l[k].replace(/"/g, '\\"')}"`).join(",")}}`;
}

class Counter {
  private v = new Map<string, { l: Labels; n: number }>();
  constructor(public name: string, public help: string) {}
  inc(l: Labels = {}, d = 1) {
    const k = labelKey(l);
    const c = this.v.get(k);
    if (c) c.n += d;
    else this.v.set(k, { l, n: d });
  }
  render(): string {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.v.size === 0) out.push(`${this.name} 0`);
    else for (const { l, n } of this.v.values()) out.push(`${this.name}${renderLabels(l)} ${n}`);
    return out.join("\n");
  }
}

class Gauge {
  private v = new Map<string, { l: Labels; n: number }>();
  constructor(public name: string, public help: string) {}
  set(l: Labels, n: number) {
    this.v.set(labelKey(l), { l, n });
  }
  inc(l: Labels = {}, d = 1) {
    const k = labelKey(l);
    const c = this.v.get(k);
    if (c) c.n += d;
    else this.v.set(k, { l, n: d });
  }
  dec(l: Labels = {}, d = 1) {
    this.inc(l, -d);
  }
  render(): string {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.v.size === 0) out.push(`${this.name} 0`);
    else for (const { l, n } of this.v.values()) out.push(`${this.name}${renderLabels(l)} ${n}`);
    return out.join("\n");
  }
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];

class Histogram {
  private series = new Map<
    string,
    { l: Labels; counts: number[]; sum: number; count: number }
  >();
  constructor(public name: string, public help: string, private buckets: number[] = BUCKETS) {}
  observe(l: Labels, secs: number) {
    const k = labelKey(l);
    let s = this.series.get(k);
    if (!s) {
      s = { l, counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(k, s);
    }
    s.sum += secs;
    s.count += 1;
    for (let i = 0; i < this.buckets.length; i++) if (secs <= this.buckets[i]) s.counts[i] += 1;
  }
  render(): string {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      let cum = 0;
      for (let i = 0; i < this.buckets.length; i++) {
        cum += s.counts[i];
        out.push(`${this.name}_bucket${renderLabels({ ...s.l, le: String(this.buckets[i]) })} ${cum}`);
      }
      out.push(`${this.name}_bucket${renderLabels({ ...s.l, le: "+Inf" })} ${s.count}`);
      out.push(`${this.name}_sum${renderLabels(s.l)} ${s.sum}`);
      out.push(`${this.name}_count${renderLabels(s.l)} ${s.count}`);
    }
    return out.join("\n");
  }
}

const items: Array<Counter | Gauge | Histogram> = [];
function reg<T extends Counter | Gauge | Histogram>(m: T): T {
  items.push(m);
  return m;
}

export const workerJobs = reg(
  new Counter("memhub_worker_jobs_total", "Worker jobs processed"),
);
export const workerJobDuration = reg(
  new Histogram("memhub_worker_job_duration_seconds", "Worker job duration"),
);
export const workerActive = reg(
  new Gauge("memhub_worker_active", "Worker jobs currently executing"),
);
export const workerEmbedRequests = reg(
  new Counter("memhub_worker_embed_requests_total", "Worker embedding calls"),
);
export const workerEmbedTokens = reg(
  new Counter("memhub_worker_embed_tokens_total", "Worker embedding tokens"),
);
export const workerEmbedDuration = reg(
  new Histogram("memhub_worker_embed_duration_seconds", "Worker embedding call duration"),
);
export const workerGenerateRequests = reg(
  new Counter("memhub_worker_generate_requests_total", "Worker generation calls"),
);
export const workerGenerateDuration = reg(
  new Histogram("memhub_worker_generate_duration_seconds", "Worker generation call duration"),
);
export const workerConflicts = reg(
  new Counter("memhub_worker_conflicts_detected_total", "Conflicts detected"),
);
export const qdrantSync = reg(
  new Counter("memhub_qdrant_sync_total", "Qdrant sync attempts by kind and result"),
);
export const qdrantSyncDuration = reg(
  new Histogram("memhub_qdrant_sync_duration_seconds", "Qdrant sync duration"),
);
export const qdrantUnsynced = reg(
  new Gauge("memhub_qdrant_unsynced_embeddings", "Unsynced embeddings remaining"),
);

export function renderMetrics(): string {
  return items.map((m) => m.render()).join("\n") + "\n";
}
