// Minimal Memory Hub client. Uses global fetch (Node 18+, Bun, browsers).
import type {
  CreateMemoryRequest,
  CreateMemoryResponse,
  Memory,
  SearchRequest,
  SearchResponse,
  ContextPackRequest,
  ContextPackResponse,
  Conversation,
  Turn,
  Document,
  Chunk,
} from "./types.ts";

export interface ClientOptions {
  baseUrl: string;
  token: string;
  workspaceId?: string;
  /**
   * Sent as X-Agent-Id. With an agent-bound token it may be omitted (or must
   * equal the bound agent); with an unbound token the server acts as
   * "default", an agent with no special rights, when it is omitted.
   */
  agentId?: string;
  fetch?: typeof fetch;
}

export interface AppendTurnRequest {
  role: Turn["role"];
  content: string;
  event_id?: string;
  turn_index?: number;
  tool_name?: string;
  tool_payload?: unknown;
  tokens_in?: number;
  tokens_out?: number;
  model?: string;
}

export interface AppendTurnResponse {
  id: string;
  turn_index: number;
  duplicate: boolean;
  /** The idempotency key used (yours, or the one generated for this request). */
  event_id?: string;
}

/** A random idempotency key for appendTurn. Generate it once per turn and reuse it on retries. */
export function newEventId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export class MemoryHubError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
    this.name = "MemoryHubError";
  }
}

export class MemoryHubClient {
  private baseUrl: string;
  private token: string;
  private workspaceId?: string;
  private agentId?: string;
  private fetchImpl: typeof fetch;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.token = opts.token;
    this.workspaceId = opts.workspaceId;
    this.agentId = opts.agentId;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      ...(extraHeaders ?? {}),
    };
    if (this.workspaceId) headers["x-workspace-id"] = this.workspaceId;
    if (this.agentId) headers["x-agent-id"] = this.agentId;
    if (body !== undefined && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
    }
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      init.body = body instanceof FormData ? body : JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    const ct = res.headers.get("content-type") ?? "";
    const parsed = ct.includes("application/json") ? await res.json() : await res.text();
    if (!res.ok) {
      const msg = typeof parsed === "object" && parsed && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}`;
      throw new MemoryHubError(res.status, parsed, msg);
    }
    return parsed as T;
  }

  // ---- memories -----------------------------------------------------------

  createMemory(req: CreateMemoryRequest): Promise<CreateMemoryResponse> {
    return this.req("POST", "/memories", req);
  }

  getMemory(id: string): Promise<Memory> {
    return this.req("GET", `/memories/${id}`);
  }

  listMemories(opts: { limit?: number; offset?: number; status?: string; type?: string } = {}): Promise<{ results: Memory[]; total: number; limit: number; offset: number }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) qs.set(k, String(v));
    const q = qs.toString();
    return this.req("GET", `/memories${q ? `?${q}` : ""}`);
  }

  updateMemory(id: string, patch: Partial<Memory>): Promise<Memory> {
    return this.req("PATCH", `/memories/${id}`, patch);
  }

  deleteMemory(id: string): Promise<void> {
    return this.req("DELETE", `/memories/${id}`);
  }

  searchMemories(req: SearchRequest): Promise<{ results: SearchResponse["memories"] }> {
    return this.req("POST", "/memories/search", req);
  }

  supersedeMemory(id: string, req: { by_id: string; reason?: string }): Promise<{ id: string; superseded_by: string }> {
    return this.req("POST", `/memories/${id}/supersede`, req);
  }

  resolveConflict(id: string, req: { decision: "keep_new" | "keep_old" | "keep_both"; reason?: string }): Promise<{ id: string; decision: string; other_id: string }> {
    return this.req("POST", `/memories/${id}/resolve`, req);
  }

  // ---- search / context ---------------------------------------------------

  search(req: SearchRequest): Promise<SearchResponse> {
    return this.req("POST", "/search", req);
  }

  packContext(req: ContextPackRequest): Promise<ContextPackResponse> {
    return this.req("POST", "/context/pack", req);
  }

  // ---- documents ----------------------------------------------------------

  createDocumentJson(req: { filename: string; content_b64: string; mime_type?: string; scope?: string }): Promise<Document> {
    return this.req("POST", "/documents", req);
  }

  uploadDocument(file: Blob | File, opts: { scope?: "private" | "workspace" | "shared" | "public" } = {}): Promise<Document> {
    const fd = new FormData();
    fd.append("file", file);
    if (opts.scope) fd.append("scope", opts.scope);
    return this.req("POST", "/documents", fd);
  }

  getDocument(id: string): Promise<Document> {
    return this.req("GET", `/documents/${id}`);
  }

  listDocuments(opts: { limit?: number; offset?: number; status?: string } = {}): Promise<{ documents: Document[] }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) qs.set(k, String(v));
    const q = qs.toString();
    return this.req("GET", `/documents${q ? `?${q}` : ""}`);
  }

  listChunks(documentId: string): Promise<{ chunks: Chunk[] }> {
    return this.req("GET", `/documents/${documentId}/chunks`);
  }

  // ---- conversations ------------------------------------------------------

  createConversation(req: { title?: string; session_id?: string; project_id?: string } = {}): Promise<Conversation> {
    return this.req("POST", "/conversations", req);
  }

  /**
   * Appends a turn. The server needs an idempotency key: pass `event_id` (a
   * stable id for this turn, e.g. your message id) or a legacy `turn_index`.
   * When neither is given, a random event_id is generated AND written back to
   * `req.event_id`, so retrying with the same request object reuses it and the
   * server deduplicates the turn (`duplicate: true`). The key is also returned.
   */
  async appendTurn(conversationId: string, req: AppendTurnRequest): Promise<AppendTurnResponse> {
    if (req.event_id === undefined && req.turn_index === undefined) req.event_id = newEventId();
    const res = await this.req<AppendTurnResponse>("POST", `/conversations/${conversationId}/turns`, req);
    return { ...res, event_id: req.event_id ?? res.event_id };
  }

  listTurns(conversationId: string): Promise<{ turns: Turn[] }> {
    return this.req("GET", `/conversations/${conversationId}/turns`);
  }

  closeConversation(conversationId: string): Promise<unknown> {
    return this.req("POST", `/conversations/${conversationId}/close`);
  }

  // ---- health -------------------------------------------------------------

  healthz(): Promise<{ ok: boolean; db: boolean; embed_api: boolean }> {
    return this.req("GET", "/healthz");
  }
}
