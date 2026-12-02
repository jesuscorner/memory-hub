// src/index.ts — REST API entrypoint (plugin-host)
import { randomUUID } from "node:crypto";
import { config, embedConfigWarnings } from "./config.ts";
import { authenticate, authenticateTenantAdmin, AuthError, clientAddress, sameSecret } from "./auth.ts";
import * as mem from "./api/memories.ts";
import * as doc from "./api/documents.ts";
import * as episodes from "./api/episodes.ts";
import * as conv from "./api/conversations.ts";
import * as srch from "./api/search.ts";
import * as ctx from "./api/context.ts";
import * as admin from "./api/admin.ts";
import * as gov from "./api/governance.ts";
import * as topics from "./api/topics.ts";
import { scanContent } from "./pii-scanner.ts";
import * as health from "./api/health.ts";
import * as datasets from "./api/datasets.ts";
import { httpRequests, httpDuration, routePattern } from "./metrics.ts";
import { traceHttpRequest } from "./tracing.ts";

interface Handler {
  (req: Request, url: URL, params: Record<string, string>): Promise<Response>;
}

interface Route {
  method: string;
  path: string;
  pattern: RegExp;
  handler: Handler;
  paramNames: string[];
  needsAuth: boolean;
}

const routes: Route[] = [];

function r(
  method: string,
  path: string,
  handler: Handler,
  needsAuth = true,
): void {
  const paramNames: string[] = [];
  const pattern = new RegExp(
    "^" +
      path.replace(/:([a-zA-Z_]+)/g, (_, n) => {
        paramNames.push(n);
        return "([^/]+)";
      }) +
      "$",
  );
  routes.push({ method, path, pattern, handler, paramNames, needsAuth });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new AuthError(400, "invalid JSON body");
  }
}

/** Parses an integer query parameter, falling back to `def` and clamping to [min, max]. */
function intParam(value: string | null, def: number, min: number, max: number): number {
  const n = value === null ? def : Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
}

function scopeHint(req: Request, url: URL, key: "project_id" | "session_id"): string | undefined {
  const header = key === "project_id" ? "x-project-id" : "x-session-id";
  const value = req.headers.get(header) ?? url.searchParams.get(key) ?? undefined;
  return value && value.trim() ? value.trim() : undefined;
}

function mergeScopeHints<T extends { project_id?: string | null; session_id?: string | null }>(
  req: Request,
  url: URL,
  body: T,
): T {
  const projectId = scopeHint(req, url, "project_id");
  const sessionId = scopeHint(req, url, "session_id");
  if (!body.project_id && projectId) body.project_id = projectId;
  if (!body.session_id && sessionId) body.session_id = sessionId;
  return body;
}

// ---------------------------------------------------------------------------
// Health (no auth)
// ---------------------------------------------------------------------------
r(
  "GET",
  "/healthz",
  async () => {
    const h = await health.healthz();
    return json(h.status, h.body);
  },
  false,
);
r(
  "GET",
  "/livez",
  async () => {
    const h = await health.livez();
    return json(h.status, h.body);
  },
  false,
);
r(
  "GET",
  "/readyz",
  async () => {
    const h = await health.readyz();
    return json(h.status, h.body);
  },
  false,
);
r(
  "GET",
  "/metrics",
  async (req) => {
    // Closed by default: without METRICS_TOKEN nobody can scrape (labels carry
    // tenant, workspace and agent ids). Compared in constant time.
    const m = /^Bearer\s+(\S+)$/i.exec((req.headers.get("authorization") ?? "").trim());
    if (!config.metricsToken || !m || !sameSecret(m[1], config.metricsToken)) {
      return json(401, { error: "unauthorized" });
    }
    const h = await health.metrics();
    return new Response(h.body, {
      status: h.status,
      headers: { "content-type": h.contentType },
    });
  },
  false,
);

// ---------------------------------------------------------------------------
// Admin (DLQ + job management)
// ---------------------------------------------------------------------------
r('GET', '/admin/jobs', async (req, u) => {
  const scope = await authenticateTenantAdmin(req);
  if (!scope.isAdmin) return json(403, { error: 'admin only' });
  const sp = u.searchParams;
  const status = sp.get('status');
  const workspace = sp.get('workspace');
  const limit = intParam(sp.get("limit"), 50, 1, 1000);
  const offset = intParam(sp.get("offset"), 0, 0, 1_000_000);
  const res = await admin.listAllJobs(scope, status, limit, offset, workspace);
  return json(res.status, res.body);
}, true);

r('GET', '/admin/jobs/failed', async (req, u) => {
  const scope = await authenticateTenantAdmin(req);
  if (!scope.isAdmin) return json(403, { error: 'admin only' });
  const sp = u.searchParams;
  const limit = intParam(sp.get("limit"), 50, 1, 1000);
  const offset = intParam(sp.get("offset"), 0, 0, 1_000_000);
  const res = await admin.listFailedJobs(scope, limit, offset, sp.get('workspace'));
  return json(res.status, res.body);
}, true);

r('POST', '/admin/jobs/requeue', async (req) => {
  const scope = await authenticateTenantAdmin(req);
  if (!scope.isAdmin) return json(403, { error: 'admin only' });
  const body = await readJson<{ ids?: number[] }>(req);
  const res = await admin.requeueJobs(scope, body?.ids ?? null);
  return json(res.status, res.body);
}, true);

r('GET', '/admin/jobs/stats', async (req) => {
  const scope = await authenticateTenantAdmin(req);
  if (!scope.isAdmin) return json(403, { error: 'admin only' });
  const res = await admin.jobStats(scope);
  return json(res.status, res.body);
}, true);

// ---------------------------------------------------------------------------
// Governance (override/conflict list/entity graph/proactive context)
// Review and delete are served by the memories routes below (one handler per
// method and path; test/routes.test.ts enforces it).
// ---------------------------------------------------------------------------
r('POST', '/memories/:id/override', async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<{ content?: unknown; reason?: unknown }>(req);
  const res = await gov.overrideMemory(scope, p.id, body?.content, body?.reason);
  return json(res.status, res.body);
}, true);

r('GET', '/memories/conflicts', async (req) => {
  const scope = await authenticate(req);
  const res = await gov.listConflicts(scope);
  return json(res.status, res.body);
}, true);

r('GET', '/entities/graph', async (req, u) => {
  const scope = await authenticate(req);
  const sp = u.searchParams;
  const limit = intParam(sp.get("limit"), 50, 1, 1000);
  const res = await gov.getEntityGraph(scope, limit);
  return json(res.status, res.body);
}, true);

r('GET', '/proactive-context', async (req, u) => {
  const scope = await authenticate(req);
  const sp = u.searchParams;
  const query = sp.get('query') ?? '';
  const res = await gov.getProactiveContext(scope as any, query);
  return json(res.status, res.body);
}, true);

// PII scan endpoint (pre-ingest check)
r('POST', '/scan/pii', async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<{ content: string }>(req);
  const result = scanContent(body.content);
  return json(200, result);
}, true);

// ---------------------------------------------------------------------------
// Memories
// ---------------------------------------------------------------------------
r("POST", "/memories", async (req, url) => {
  const scope = await authenticate(req);
  const body = mergeScopeHints(req, url, await readJson<Parameters<typeof mem.createMemory>[1]>(req));
  const res = await mem.createMemory(scope, body);
  return json(res.status, res.body);
});
r("GET", "/memories", async (req, u) => {
  const scope = await authenticate(req);
  const q: Parameters<typeof mem.listMemories>[1] = {};
  const sp = u.searchParams;
  if (sp.has('project_ids')) q.project_ids = sp.get('project_ids')!;
  if (sp.has('owner_agent_ids')) q.owner_agent_ids = sp.get('owner_agent_ids')!;
  if (sp.has('unassigned_project')) q.unassigned_project = sp.get('unassigned_project') === 'true';
  if (sp.has("limit")) q.limit = intParam(sp.get("limit"), 50, 1, 1000);
  if (sp.has("offset")) q.offset = intParam(sp.get("offset"), 0, 0, 1_000_000);
  if (sp.has("status")) q.status = sp.get("status") as any;
  if (sp.has("type")) q.type = sp.get("type") ?? undefined;
  if (sp.has("category")) q.category = sp.get("category") ?? undefined;
  if (sp.has("origin")) q.origin = sp.get("origin") ?? undefined;
  if (sp.has("scope")) q.scope = sp.get("scope") as any;
  if (sp.has("since")) q.since = sp.get("since") ?? undefined;
  if (sp.has("min_importance")) q.min_importance = parseFloat(sp.get("min_importance")!);
  if (sp.has("pinned")) q.pinned = sp.get("pinned") === "true";
  if (sp.has("project_id")) q.project_id = sp.get("project_id") ?? undefined;
  if (sp.has("agent_id")) q.agent_id = sp.get("agent_id") ?? undefined;
  if (sp.has("source_type")) q.source_type = sp.get("source_type") ?? undefined;
  if (sp.has("truth_status")) q.truth_status = sp.get("truth_status") as any;
  const res = await mem.listMemories(scope, q);
  return json(res.status, res.body);
});
r("GET", "/memories/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await mem.getMemory(scope, p.id);
  return json(res.status, res.body);
});
r("GET", "/agents/:agentId/memories", async (req, u, p) => {
  const scope = await authenticate(req);
  const q: Parameters<typeof mem.listAgentAccessibleMemories>[2] = {};
  const sp = u.searchParams;
  if (sp.has("limit")) q.limit = intParam(sp.get("limit"), 500, 1, 1000);
  if (sp.has("offset")) q.offset = intParam(sp.get("offset"), 0, 0, 1_000_000);
  if (sp.has("status")) q.status = sp.get("status") as any;
  if (sp.has("type")) q.type = sp.get("type") ?? undefined;
  if (sp.has("include_user_personal")) q.include_user_personal = sp.get("include_user_personal") !== "false";
  if (sp.has("user_id")) q.user_id = sp.get("user_id") ?? undefined;
  const res = await mem.listAgentAccessibleMemories(scope, p.agentId, q);
  return json(res.status, res.body);
});
r("PATCH", "/memories/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.patchMemory>[2]>(req);
  const res = await mem.patchMemory(scope, p.id, body);
  return json(res.status, res.body);
});
r("DELETE", "/memories/:id", async (req, u, p) => {
  const scope = await authenticate(req);
  const hard = u.searchParams.get("hard") === "true";
  const reason = u.searchParams.get("reason");
  const res = await mem.deleteMemory(scope, p.id, hard, reason);
  return new Response(null, { status: res.status });
});
r("POST", "/memories/search", async (req, url) => {
  const scope = await authenticate(req);
  const body = mergeScopeHints(req, url, await readJson<Parameters<typeof mem.searchMemories>[1]>(req));
  const res = await mem.searchMemories(scope, body);
  return json(res.status, res.body);
});
r("POST", "/memories/:id/feedback", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.feedbackMemory>[2]>(req);
  const res = await mem.feedbackMemory(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/memories/conflicts/auto-resolve", async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.autoResolveConflicts>[1]>(req);
  const res = await mem.autoResolveConflicts(scope, body);
  return json(res.status, res.body);
});
r("POST", "/memories/:id/supersede", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.supersedeMemory>[2]>(req);
  const res = await mem.supersedeMemory(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/memories/:id/resolve", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.resolveConflict>[2]>(req);
  const res = await mem.resolveConflict(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/memories/:id/review", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof mem.reviewMemory>[2]>(req);
  const res = await mem.reviewMemory(scope, p.id, body);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Episodes — episodic graph
// ---------------------------------------------------------------------------
r("GET", "/episodes", async (req, u) => {
  const scope = await authenticate(req);
  const limit = intParam(u.searchParams.get("limit"), 20, 1, 100);
  const offset = intParam(u.searchParams.get("offset"), 0, 0, 1_000_000);
  const res = await episodes.listEpisodes(scope, limit, offset);
  return json(res.status, res.body);
});
r("GET", "/episodes/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await episodes.getEpisode(scope, p.id);
  return json(res.status, res.body);
});
r("POST", "/episodes/search", async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<{ query?: unknown; limit?: unknown }>(req);
  const res = await episodes.searchEpisodes(scope, body?.query, body?.limit);
  return json(res.status, res.body);
});

r("GET", "/topics", async (req, u) => {
  const scope = await authenticate(req);
  const sp = u.searchParams;
  const res = await topics.listTopics(scope, {
    limit: sp.has("limit") ? intParam(sp.get("limit"), 20, 1, 1000) : 20,
    offset: sp.has("offset") ? intParam(sp.get("offset"), 0, 0, 1_000_000) : 0,
    query: sp.get("q") ?? undefined,
    leaves: sp.get("leaves") !== "0",
  });
  return json(res.status, res.body);
});
r("GET", "/topics/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await topics.getTopic(scope, p.id);
  return json(res.status, res.body);
});
r("POST", "/topics/search", async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<{ query: string; k?: number; facets?: Record<string, string>; leaves?: boolean }>(req);
  const res = await topics.searchTopics(scope, body);
  return json(res.status, res.body);
});
r("POST", "/topics/:id/contrast", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await topics.contrastTopic(scope, p.id);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
r("POST", "/documents", async (req) => {
  const scope = await authenticate(req);
  const ct = req.headers.get("content-type") ?? "";
  let filename = "upload.bin";
  let bytes: Uint8Array;
  let mime: string | null = null;
  let docScope: "private" | "workspace" | "shared" | "public" = "workspace";
  let docMeta: Record<string, unknown> | undefined;

  if (ct.startsWith("multipart/form-data")) {
    const fd = await req.formData();
    const f = fd.get("file");
    if (!(f instanceof File)) return json(400, { error: "missing file field" });
    filename = f.name || filename;
    mime = f.type || null;
    bytes = new Uint8Array(await f.arrayBuffer());
    const s = fd.get("scope");
    if (typeof s === "string" && (s === "private" || s === "workspace" || s === "shared" || s === "public"))
      docScope = s;
  } else if (ct.startsWith("application/json")) {
    const body = await readJson<{
      filename: string;
      content_b64: string;
      mime_type?: string;
      scope?: typeof docScope;
      metadata?: Record<string, unknown>;
    }>(req);
    filename = body.filename;
    if (!filename || typeof filename !== "string" || !filename.trim()) {
      return json(400, { error: "filename is required" });
    }
    mime = body.mime_type ?? null;
    if (!body.content_b64 || typeof body.content_b64 !== "string") {
      return json(400, { error: "content_b64 is required" });
    }
    const b64regex = /^[A-Za-z0-9+/=]+$/;
    if (!b64regex.test(body.content_b64)) {
      return json(400, { error: "invalid base64 encoding" });
    }
    try {
      bytes = Uint8Array.from(Buffer.from(body.content_b64, "base64"));
      if (bytes.length === 0 && body.content_b64.length > 0) {
        return json(400, { error: "invalid base64 content" });
      }
    } catch {
      return json(400, { error: "invalid base64 encoding" });
    }
    if (body.scope) docScope = body.scope;
    docMeta = body.metadata;
  } else {
    return json(400, { error: "unsupported content-type" });
  }
  const res = await doc.uploadDocument(scope, filename, bytes, mime, docScope, docMeta);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Batch document upload: multiple documents in one request
// ---------------------------------------------------------------------------
r("POST", "/documents/batch", async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<{ files?: unknown; doc_class?: string; scope?: string; language?: string }>(req);
  const files = body?.files as Array<Record<string, any>> | undefined;
  if (!Array.isArray(files) || files.length === 0) {
    return json(400, { error: "files must be a non-empty array" });
  }
  const sharedClass = body.doc_class ?? "otro";
  const docScope = (body.scope ?? "workspace") as "private" | "workspace" | "shared" | "public";
  if (!["private", "workspace", "shared", "public"].includes(docScope)) return json(400, { error: "invalid scope" });
  if (files.length > 100) return json(413, { error: "max 100 files per request" });
  const results = [];
  for (const file of files) {
    const content = file.content ?? "";
    if (!content) continue;
    const filename = file.filename ?? ("batch-" + Date.now() + ".md");
    const mime = file.mime_type ?? "text/markdown";
    try {
      const res = await doc.uploadDocument(scope, filename, new TextEncoder().encode(content), mime, docScope, {
        doc_class: file.doc_class ?? sharedClass,
        ...(file.language || body.language ? { language: file.language ?? body.language } : {}),
      });
      results.push({ filename, ...(res.body as Record<string, unknown>) });
    } catch (e) {
      console.error(`[documents/batch] ${filename}: ${(e as Error).message}`);
      results.push({ error: "upload failed", filename });
    }
  }
  return json(200, { ok: true, count: results.length, results });
});

r("GET", "/documents", async (req, u) => {
  const scope = await authenticate(req);
  const limit = intParam(u.searchParams.get("limit"), 50, 1, 200);
  const offset = intParam(u.searchParams.get("offset"), 0, 0, 1_000_000);
  const res = await doc.listDocuments(scope, limit, offset);
  return json(res.status, res.body);
});
r("GET", "/documents/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await doc.getDocument(scope, p.id);
  return json(res.status, res.body);
});
r("GET", "/documents/:id/blob", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await doc.getDocumentBlob(scope, p.id);
  if (!res) return json(404, { error: "not found" });
  return new Response(res.data, {
    status: 200,
    headers: {
      "content-type": res.mimeType,
      "content-disposition": `attachment; filename="${res.filename}"`,
    },
  });
});
r("GET", "/documents/:id/chunks", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await doc.listDocumentChunks(scope, p.id);
  return json(res.status, res.body);
});
r("DELETE", "/documents/:id", async (req, u, p) => {
  const scope = await authenticate(req);
  const hard = u.searchParams.get("hard") === "true";
  const reason = u.searchParams.get("reason");
  const res = await doc.deleteDocument(scope, p.id, hard, reason);
  return new Response(null, { status: res.status });
});

// ---------------------------------------------------------------------------
// Conversations (deterministic path)
// ---------------------------------------------------------------------------
r("POST", "/conversations", async (req, url) => {
  const scope = await authenticate(req);
  const body = mergeScopeHints(req, url, await readJson<Parameters<typeof conv.createConversation>[1]>(req));
  const res = await conv.createConversation(scope, body);
  return json(res.status, res.body);
});
r("POST", "/conversations/:id/turns", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof conv.appendTurn>[2]>(req);
  const res = await conv.appendTurn(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/conversations/:id/close", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await conv.closeConversation(scope, p.id);
  return json(res.status, res.body);
});
r("GET", "/conversations/:id/turns", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await conv.listTurns(scope, p.id);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Unified search
// ---------------------------------------------------------------------------
r("POST", "/search", async (req, url) => {
  const scope = await authenticate(req);
  const body = mergeScopeHints(req, url, await readJson<Parameters<typeof srch.search>[1]>(req));
  const res = await srch.search(scope, body);
  return json(res.status, res.body);
});

r("POST", "/context/pack", async (req, url) => {
  const scope = await authenticate(req);
  const body = mergeScopeHints(req, url, await readJson<Parameters<typeof ctx.packContext>[1]>(req));
  const res = await ctx.packContext(scope, body);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Tabular datasets (generic capability: JSONB rows + parameterised filters)
// ---------------------------------------------------------------------------
r("POST", "/datasets", async (req) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof datasets.createDataset>[1]>(req);
  const res = await datasets.createDataset(scope, body);
  return json(res.status, res.body);
});
r("GET", "/datasets", async (req, u) => {
  const scope = await authenticate(req);
  const limit = intParam(u.searchParams.get("limit"), 50, 1, 200);
  const offset = intParam(u.searchParams.get("offset"), 0, 0, 1_000_000);
  const res = await datasets.listDatasets(scope, limit, offset);
  return json(res.status, res.body);
});
r("GET", "/datasets/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await datasets.getDataset(scope, p.id);
  return json(res.status, res.body);
});
r("POST", "/datasets/:id/rows", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof datasets.appendRows>[2]>(req);
  const res = await datasets.appendRows(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/datasets/:id/query", async (req, _u, p) => {
  const scope = await authenticate(req);
  const body = await readJson<Parameters<typeof datasets.queryDataset>[2]>(req);
  const res = await datasets.queryDataset(scope, p.id, body);
  return json(res.status, res.body);
});
r("DELETE", "/datasets/:id", async (req, _u, p) => {
  const scope = await authenticate(req);
  const res = await datasets.deleteDataset(scope, p.id);
  return new Response(res.body ? JSON.stringify(res.body) : null, {
    status: res.status,
    headers: res.body ? { "content-type": "application/json" } : {},
  });
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------
r("POST", "/admin/users", async (req) => {
  const scope = await authenticateTenantAdmin(req);
  const body = await readJson<Parameters<typeof admin.createUser>[1]>(req);
  const res = await admin.createUser(scope, body);
  return json(res.status, res.body);
});
r("POST", "/admin/workspaces", async (req) => {
  const scope = await authenticateTenantAdmin(req);
  const body = await readJson<Parameters<typeof admin.createWorkspace>[1]>(req);
  const res = await admin.createWorkspace(scope, body);
  return json(res.status, res.body);
});
r("POST", "/admin/workspaces/:id/members", async (req, _u, p) => {
  const scope = await authenticateTenantAdmin(req);
  const body = await readJson<Parameters<typeof admin.addWorkspaceMember>[2]>(req);
  const res = await admin.addWorkspaceMember(scope, p.id, body);
  return json(res.status, res.body);
});
r("POST", "/admin/agents", async (req) => {
  const scope = await authenticateTenantAdmin(req);
  const body = await readJson<Parameters<typeof admin.createAgent>[1]>(req);
  const res = await admin.createAgent(scope, body);
  return json(res.status, res.body);
});
r("POST", "/admin/tokens", async (req) => {
  const scope = await authenticateTenantAdmin(req);
  const body = await readJson<Parameters<typeof admin.createApiToken>[1]>(req);
  const res = await admin.createApiToken(scope, body);
  return json(res.status, res.body);
});
r("DELETE", "/admin/tokens/:id", async (req, _u, p) => {
  const scope = await authenticateTenantAdmin(req);
  const res = await admin.revokeApiToken(scope, p.id);
  return json(res.status, res.body);
});
r("GET", "/audit", async (req, u) => {
  const scope = await authenticateTenantAdmin(req);
  const ws = u.searchParams.get("workspace");
  const since = u.searchParams.get("since");
  const limit = intParam(u.searchParams.get("limit"), 100, 1, 1000);
  const res = await admin.listAudit(scope, ws, since, limit);
  return json(res.status, res.body);
});
r("GET", "/admin/stats", async (req) => {
  const scope = await authenticateTenantAdmin(req);
  const res = await admin.jobStats(scope);
  return json(res.status, res.body);
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
// PostgreSQL errors caused by client input: bad text representation (uuid,
// number, enum), value too long, numeric or datetime out of range, invalid
// parameter value, invalid byte sequence (e.g. NUL), NOT NULL and CHECK violations.
const CLIENT_INPUT_PG_CODES = new Set([
  "22P02", "22001", "22003", "22007", "22008", "22021", "22023", "23502", "23514",
]);

/** Maps an exception to a response. Internal details are logged, never returned. */
function errorResponse(e: unknown, req: Request, url: URL): Response {
  if (e instanceof AuthError) {
    const headers: Record<string, string> = e.retryAfter ? { "retry-after": String(e.retryAfter) } : {};
    return json(e.status, { error: e.message }, headers);
  }
  // A malformed percent-encoding in the path (decodeURIComponent) is a client error.
  if (e instanceof URIError) return json(400, { error: "malformed URL encoding" });
  const pgCode = (e as { code?: string }).code;
  // Malformed or out-of-range client input reaching Postgres.
  if (pgCode && CLIENT_INPUT_PG_CODES.has(pgCode)) {
    return json(400, { error: "invalid input" });
  }
  if (pgCode === "23503") return json(400, { error: "invalid reference" });
  if (pgCode === "23505") return json(409, { error: "already exists" });
  const status = (e as { status?: number }).status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return json(status, { error: (e as Error).message });
  }
  const requestId = randomUUID();
  console.error(`[error] ${requestId} ${req.method} ${url.pathname}: ${(e as Error)?.message}`);
  if ((e as Error)?.stack) console.error((e as Error).stack);
  return json(500, { error: "internal error", request_id: requestId });
}

/**
 * Client address for the failed-auth rate limit. With TRUST_PROXY=true (one
 * trusted reverse proxy in front), the address is the RIGHTMOST
 * X-Forwarded-For entry: the one appended by that proxy. Entries to its left
 * come from the client and are never trusted (a client could otherwise rotate
 * them to escape the limit or blame another address).
 */
function pickClientIp(forwardedFor: string | null, peer: string | undefined, trustProxy: boolean): string {
  if (trustProxy) {
    const hops = (forwardedFor ?? "").split(",").map((h) => h.trim()).filter(Boolean);
    const fwd = hops[hops.length - 1];
    if (fwd) return fwd;
  }
  return peer ?? "unknown";
}

function clientIp(req: Request, server: { requestIP(r: Request): { address: string } | null }): string {
  return pickClientIp(req.headers.get("x-forwarded-for"), server.requestIP(req)?.address, config.trustProxy);
}

async function dispatch(req: Request, server: { requestIP(r: Request): { address: string } | null }): Promise<Response> {
  const url = new URL(req.url);
  clientAddress.set(req, clientIp(req, server));
  const t0 = performance.now();
  let routePath: string = routePattern(url.pathname);
  let res: Response;
  for (const route of routes) {
    if (route.method !== req.method) continue;
    const m = route.pattern.exec(url.pathname);
    if (!m) continue;
    routePath = route.path;
    const params: Record<string, string> = {};
    try {
      route.paramNames.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
      res = await traceHttpRequest(routePath, req, () => route.handler(req, url, params));
    } catch (e) {
      res = errorResponse(e, req, url);
    }
    const labels = { route: routePath, method: req.method, status: String(res!.status) };
    httpRequests.inc(labels);
    httpDuration.observe(
      { route: routePath, method: req.method },
      (performance.now() - t0) / 1000,
    );
    return res!;
  }
  res = json(404, { error: "not found" });
  httpRequests.inc({ route: routePath, method: req.method, status: "404" });
  httpDuration.observe({ route: routePath, method: req.method }, (performance.now() - t0) / 1000);
  return res;
}

// Exported for tests (test/routes.test.ts); the server starts only when this
// file is the entrypoint (`bun run src/index.ts`).
export { routes, dispatch, clientIp, pickClientIp };

if (import.meta.main) {
  const server = Bun.serve({
    port: config.port,
    hostname: process.env.BIND_ADDRESS ?? "0.0.0.0",
    idleTimeout: 30,
    fetch: dispatch,
  });
  console.log(`[memory-hub-plugin] listening on http://${server.hostname}:${server.port}`);
  console.log(`[memory-hub-plugin] db=${config.databaseUrl.replace(/:[^@]+@/, ":***@")}`);
  console.log(`[memory-hub-plugin] embed=${config.embedOpenaiBaseUrl} model=${config.embedModel}`);
  if (!config.metricsToken) console.warn("[memory-hub-plugin] METRICS_TOKEN is not set: GET /metrics answers 401");
  for (const w of embedConfigWarnings(config)) console.warn(`[memory-hub-plugin] WARNING: ${w}`);
}
