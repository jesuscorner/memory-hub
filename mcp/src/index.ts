#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { checkAccess, isLoopback, parseOrigins } from "./http-guard.ts";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const HUB = process.env.MEMORY_HUB_URL ?? "http://localhost:7780";
const TOKEN = process.env.MEMORY_HUB_TOKEN;
const WS = process.env.MEMORY_HUB_WS ?? "default-ws";
const TRANSPORT = process.env.MCP_TRANSPORT ?? "stdio";
const PORT = parseInt(process.env.MCP_SERVER_PORT ?? "7782", 10);
const BIND_HOST = process.env.MCP_BIND_HOST ?? "127.0.0.1";
const HTTP_TOKEN = process.env.MCP_HTTP_TOKEN?.trim() || null;
const ALLOW_NO_AUTH = process.env.MCP_HTTP_ALLOW_NO_AUTH === "1";
const ALLOWED_ORIGINS = parseOrigins(process.env.MCP_ALLOWED_ORIGINS);

if (!TOKEN) {
  console.error("error: MEMORY_HUB_TOKEN is required: mint one with POST /admin/tokens (./scripts/install.sh does it for you)");
  process.exit(1);
}

class Client {
  constructor(private baseUrl: string, private token: string, private workspaceId: string) {}
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: "Bearer " + this.token, "X-Workspace-Id": this.workspaceId, "Content-Type": "application/json" };
    const res = await fetch(this.baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) { const t = await res.text().catch(() => ""); throw new Error("HTTP " + res.status + ": " + t.slice(0, 200)); }
    if (res.status === 204) return null;
    return res.json();
  }
  search(a: Record<string, unknown>) { return this.request("POST", "/search", a); }
  createMemory(a: Record<string, unknown>) { return this.request("POST", "/memories", a); }
  packContext(a: Record<string, unknown>) { return this.request("POST", "/context/pack", a); }
  listMemories(a: Record<string, unknown>) {
    const p = new URLSearchParams();
    if (a.limit) p.set("limit", String(a.limit));
    if (a.offset) p.set("offset", String(a.offset));
    const qs = p.toString();
    return this.request("GET", "/memories" + (qs ? "?" + qs : ""));
  }
  supersedeMemory(id: string, a: Record<string, unknown>) { return this.request("POST", "/memories/" + id + "/supersede", a); }
  resolveConflict(id: string, a: Record<string, unknown>) { return this.request("POST", "/memories/" + id + "/resolve", a); }
  searchTopics(a: Record<string, unknown>) { return this.request("POST", "/topics/search", a); }
  getTopic(id: string) { return this.request("GET", "/topics/" + id); }
  contrastTopic(id: string) { return this.request("POST", "/topics/" + id + "/contrast", {}); }
}

function makeServer() {
  const server = new Server({ name: "memory-hub", version: "0.6.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    const a = (args ?? {}) as Record<string, unknown>;
    const c = new Client(HUB, TOKEN!, WS); // checked at startup
    try {
      let result: unknown;
      const validTools = ["search_memory", "store_memory", "pack_context", "list_memories", "supersede_memory", "resolve_conflict", "search_topics", "get_topic", "contrast_topic"];
        if (!validTools.includes(name)) return { isError: true, content: [{ type: "text", text: "error: unknown tool: " + name }] };
        switch (name) {
        case "search_memory": result = await c.search(a); break;
        case "store_memory": result = await c.createMemory(a); break;
        case "pack_context": result = await c.packContext(a); break;
        case "list_memories": result = await c.listMemories(a); break;
        case "supersede_memory": { const { id, ...rest } = a as { id: string }; result = await c.supersedeMemory(id, rest); break; }
        case "resolve_conflict": { const { id, ...rest } = a as { id: string }; result = await c.resolveConflict(id, rest); break; }
        case "search_topics": result = await c.searchTopics(a); break;
        case "get_topic": result = await c.getTopic(String(a.id)); break;
        case "contrast_topic": result = await c.contrastTopic(String(a.id)); break;
        default: throw new Error("unknown tool: " + name);
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (e) { return { isError: true, content: [{ type: "text", text: "error: " + (e as Error).message }] }; }
  });
  return server;
}

const TOOLS = [
  { name: "search_memory", description: "Hybrid (FTS + vector) search across memories and documents.", inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" }, k: { type: "integer", default: 10, minimum: 1, maximum: 50 }, rerank: { type: "boolean", default: false }, include_documents: { type: "boolean", default: true }, include_memories: { type: "boolean", default: true } } } },
  { name: "store_memory", description: "Persist a memory. Deduplicated by content_hash.", inputSchema: { type: "object", required: ["content"], properties: { content: { type: "string" }, type: { type: "string", default: "note" }, category: { type: "string" }, importance: { type: "number", minimum: 0, maximum: 1 }, confidence: { type: "number", minimum: 0, maximum: 1 }, pinned: { type: "boolean" }, tags: { type: "array", items: { type: "string" } } } } },
  { name: "pack_context", description: "Build a token-budgeted context bundle.", inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" }, token_budget: { type: "integer", default: 4000 }, k: { type: "integer", default: 20 }, rerank: { type: "boolean", default: false }, include_pinned: { type: "boolean", default: true } } } },
  { name: "list_memories", description: "List memories in the active workspace.", inputSchema: { type: "object", properties: { limit: { type: "integer", default: 50, maximum: 200 }, offset: { type: "integer", default: 0 }, status: { type: "string" }, type: { type: "string" } } } },
  { name: "supersede_memory", description: "Mark one memory as superseded by another.", inputSchema: { type: "object", required: ["id", "by_id"], properties: { id: { type: "string" }, by_id: { type: "string" }, reason: { type: "string" } } } },
  { name: "resolve_conflict", description: "Resolve a conflicting memory.", inputSchema: { type: "object", required: ["id", "decision"], properties: { id: { type: "string" }, decision: { type: "string", enum: ["keep_new", "keep_old", "keep_both"] }, reason: { type: "string" } } } },
  { name: "search_topics", description: "Search curated topic clusters (second brain). Use for themes covered by many sources.", inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" }, k: { type: "integer", default: 8 } } } },
  { name: "get_topic", description: "Get a topic dossier: synthesis, sources, member facts.", inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
  { name: "contrast_topic", description: "Queue a re-synthesis of a topic cluster (consensus vs disputed sources).", inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
];

async function runStdio() {
  const server = makeServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[memory-hub-mcp] stdio connected to " + HUB);
}

async function runStreamableHTTP() {
  const { WebStandardStreamableHTTPServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
  );
  const sessions = new Map<string, { transport: any; server: Server }>();

  function gc() {
    if (sessions.size > 80) {
      const entries = [...sessions.entries()];
      for (const [id] of entries.slice(0, 50)) {
        try { sessions.get(id)?.transport.close(); } catch {}
        sessions.delete(id);
      }
    }
  }

  if (!HTTP_TOKEN) {
    if (!(ALLOW_NO_AUTH && isLoopback(BIND_HOST))) {
      console.error("error: MCP_HTTP_TOKEN is required for the HTTP transport " +
        "(MCP_HTTP_ALLOW_NO_AUTH=1 is only honoured when MCP_BIND_HOST is a loopback address)");
      process.exit(1);
    }
    console.error("[memory-hub-mcp] WARNING: HTTP transport without authentication (loopback only)");
  }
  const guard = { token: HTTP_TOKEN, allowedOrigins: ALLOWED_ORIGINS };
  const jsonError = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });

  const srv = Bun.serve({
    port: PORT,
    hostname: BIND_HOST,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/healthz") {
        return new Response(JSON.stringify({ status: "ok", transport: "streamable-http" }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname === "/mcp") {
        const denied = checkAccess(req.headers, guard);
        if (denied) return jsonError(denied.status, denied.error);
      }

      if (url.pathname === "/mcp" && (req.method === "GET" || req.method === "DELETE")) {
        const sessionId = req.headers.get("mcp-session-id");
        const entry = sessionId ? sessions.get(sessionId) : undefined;
        if (!entry) return jsonError(404, "unknown session");
        try {
          const response = (await entry.transport.handleRequest(req)) ?? new Response(null, { status: 202 });
          // Drop and close the session only if the transport accepted the
          // DELETE (it reports errors as non-2xx responses rather than throwing),
          // and only if no concurrent request replaced or removed it.
          if (req.method === "DELETE" && response.ok && sessions.get(sessionId!) === entry) {
            sessions.delete(sessionId!);
            try { await entry.transport.close(); } catch {}
          }
          return response;
        } catch (e) {
          console.error(`[memory-hub-mcp] ${req.method} /mcp failed: ${(e as Error).message}`);
          return jsonError(500, "internal error");
        }
      }

      if (url.pathname === "/mcp" && req.method === "POST") {
        try {
          const sessionId = req.headers.get("mcp-session-id");
          let entry = sessionId ? sessions.get(sessionId) : undefined;

          if (!entry) {
            const transport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
            });
            const server = makeServer();
            await server.connect(transport);
            // SessionId is available after handleRequest returns via response headers
            const response = await transport.handleRequest(req);
            const newSid = response?.headers.get("mcp-session-id");
            if (newSid) {
              sessions.set(newSid, { transport, server });
              gc();
              console.error("[memory-hub-mcp] new session " + newSid);
            }
            return response ?? new Response(null, { status: 202 });
          }

          const response = await entry.transport.handleRequest(req);
          return response ?? new Response(null, { status: 202 });
        } catch (e) {
          console.error("[memory-hub-mcp] error: " + (e as Error).message);
          return jsonError(500, "internal error");
        }
      }

      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404, headers: { "content-type": "application/json" },
      });
    },
  });

  console.error("[memory-hub-mcp] Streamable HTTP " + BIND_HOST + ":" + srv.port + "/mcp -> " + HUB +
    (HTTP_TOKEN ? " (bearer auth)" : " (NO auth)") + ", allowed origins: " + (ALLOWED_ORIGINS.join(",") || "none"));
}

if (TRANSPORT === "sse" || TRANSPORT === "streamable-http") {
  runStreamableHTTP();
} else {
  runStdio();
}