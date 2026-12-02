// Lightweight OTLP/HTTP JSON tracer for Bun.
// Avoids Node-specific OpenTelemetry SDK assumptions while still producing
// standards-compliant spans that Tempo can ingest.

type AttrValue =
  | { stringValue: string }
  | { intValue: number }
  | { doubleValue: number }
  | { boolValue: boolean };

interface TraceParent {
  traceId: string;
  spanId: string;
  flags: string;
}

const OTEL_ENABLED = (Bun.env.OTEL_ENABLED ?? "true").toLowerCase() !== "false";
const SERVICE_NAME = Bun.env.OTEL_SERVICE_NAME ?? "memory-hub-plugin";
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

function parseTraceparent(value: string | null): TraceParent | null {
  if (!value) return null;
  const [version, traceId, spanId, flags] = value.trim().split("-");
  if (version !== "00" || !traceId || !spanId || !flags) return null;
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) return null;
  if (!/^[0-9a-f]{16}$/.test(spanId) || /^0+$/.test(spanId)) return null;
  return { traceId, spanId, flags };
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

function shouldIgnore(pathname: string): boolean {
  return pathname === "/metrics" || pathname === "/healthz" || pathname === "/livez" || pathname === "/readyz";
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
            scope: { name: "memory-hub-bun-tracer", version: "1.0.0" },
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

export async function traceHttpRequest(route: string, req: Request, fn: () => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  if (!OTEL_ENABLED || shouldIgnore(url.pathname)) return fn();

  const parent = parseTraceparent(req.headers.get("traceparent"));
  const traceId = parent?.traceId ?? randomHex(16);
  const spanId = randomHex(8);
  const start = nowNs();
  let statusCode = 500;
  let error: unknown = null;

  try {
    const res = await fn();
    statusCode = res.status;
    return res;
  } catch (err) {
    error = err;
    statusCode = (err as { status?: number }).status ?? 500;
    throw err;
  } finally {
    const end = nowNs();
    const isError = !!error || statusCode >= 500;
    const span: Record<string, unknown> = {
      traceId,
      spanId,
      parentSpanId: parent?.spanId,
      name: `${req.method} ${route}`,
      kind: 2,
      startTimeUnixNano: start,
      endTimeUnixNano: end,
      attributes: compactAttrs([
        attr("http.request.method", req.method),
        attr("http.route", route),
        attr("url.path", url.pathname),
        attr("url.query", url.search ? url.search.slice(1) : undefined),
        attr("http.response.status_code", statusCode),
        attr("server.address", "memory-hub-plugin"),
      ]),
      status: isError
        ? { code: 2, message: error instanceof Error ? error.message : `HTTP ${statusCode}` }
        : { code: 1 },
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
    void exportSpan(span);
  }
}

if (OTEL_ENABLED) {
  console.log(`[otel] ${SERVICE_NAME} tracing enabled → ${ENDPOINT}`);
}
