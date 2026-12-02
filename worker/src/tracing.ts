// Lightweight OTLP/HTTP JSON tracer for Bun worker jobs.

type AttrValue =
  | { stringValue: string }
  | { intValue: number }
  | { doubleValue: number }
  | { boolValue: boolean };

const OTEL_ENABLED = (Bun.env.OTEL_ENABLED ?? "true").toLowerCase() !== "false";
const SERVICE_NAME = Bun.env.OTEL_SERVICE_NAME ?? "memory-hub-worker";
const SERVICE_VERSION = Bun.env.npm_package_version ?? "0.1.0";
const DEPLOY_ENV = Bun.env.DEPLOY_ENV ?? "production";
const ENDPOINT =
  Bun.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
  joinEndpoint(Bun.env.OTEL_EXPORTER_OTLP_ENDPOINT) ??
  "http://tempo:4318/v1/traces";

function joinEndpoint(base?: string): string | undefined {
  if (!base) return undefined;
  return base.endsWith("/v1/traces") ? base : `${base.replace(/\/$/, "")}/v1/traces`;
}

function nowNs(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function attr(key: string, value: string | number | boolean | null | undefined): { key: string; value: AttrValue } | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (Number.isInteger(value)) return { key, value: { intValue: value } };
  return { key, value: { doubleValue: value } };
}

function compactAttrs(items: Array<{ key: string; value: AttrValue } | null>) {
  return items.filter(Boolean) as Array<{ key: string; value: AttrValue }>;
}

async function exportSpan(span: Record<string, unknown>): Promise<void> {
  if (!OTEL_ENABLED) return;
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: compactAttrs([
            attr("service.name", SERVICE_NAME),
            attr("service.version", SERVICE_VERSION),
            attr("deployment.environment", DEPLOY_ENV),
            attr("host.name", Bun.env.HOSTNAME ?? "memory-hub"),
          ]),
        },
        scopeSpans: [
          {
            scope: { name: "memory-hub-bun-worker-tracer", version: "1.0.0" },
            spans: [span],
          },
        ],
      },
    ],
  };

  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`[otel] export failed status=${res.status} body=${body.slice(0, 200)}`);
    }
  } catch (err) {
    console.warn(`[otel] export failed: ${(err as Error).message}`);
  }
}

export async function traceJob<T>(kind: string, jobId: string, fn: () => Promise<T>): Promise<T> {
  if (!OTEL_ENABLED) return fn();

  const traceId = randomHex(16);
  const spanId = randomHex(8);
  const start = nowNs();
  let error: unknown = null;

  try {
    return await fn();
  } catch (err) {
    error = err;
    throw err;
  } finally {
    const end = nowNs();
    const span: Record<string, unknown> = {
      traceId,
      spanId,
      name: `job ${kind}`,
      kind: 1,
      startTimeUnixNano: start,
      endTimeUnixNano: end,
      attributes: compactAttrs([
        attr("job.kind", kind),
        attr("job.id", jobId),
        attr("worker.id", Bun.env.WORKER_ID),
      ]),
      status: error instanceof Error ? { code: 2, message: error.message } : { code: 1 },
    };
    if (error instanceof Error) {
      span.events = [
        {
          timeUnixNano: end,
          name: "exception",
          attributes: compactAttrs([
            attr("exception.type", error.name),
            attr("exception.message", error.message),
            attr("exception.stacktrace", error.stack),
          ]),
        },
      ];
    }
    await exportSpan(span);
  }
}

if (OTEL_ENABLED) {
  console.log(`[otel] ${SERVICE_NAME} tracing enabled → ${ENDPOINT}`);
}
