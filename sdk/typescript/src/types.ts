// Public types for the Memory Hub SDK. Mirrors the OpenAPI schemas.

export type MemoryStatus =
  | "active"
  | "superseded"
  | "archived"
  | "conflict_pending"
  | "deleted";

export type MemoryClass =
  | "fact"
  | "preference"
  | "episodic"
  | "procedural"
  | "semantic"
  | "instruction"
  | "note";

export type Scope = "private" | "workspace" | "shared" | "public";

export interface Memory {
  id: string;
  content: string;
  type?: string;
  memory_class?: MemoryClass;
  category?: string;
  scope?: Scope;
  status?: MemoryStatus;
  importance?: number;
  confidence?: number;
  pinned?: boolean;
  tags?: string[];
  origin?: string;
  project_id?: string | null;
  session_id?: string | null;
  conflict_with?: string | null;
  resolution_reason?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMemoryRequest {
  content: string;
  type?: string;
  category?: string;
  scope?: Scope;
  importance?: number;
  confidence?: number;
  pinned?: boolean;
  tags?: string[];
  origin?: string;
  project_id?: string;
  session_id?: string;
}

export interface CreateMemoryResponse {
  id: string;
  created: boolean;
  deduped: boolean;
}

export interface Document {
  id: string;
  title?: string;
  mime?: string;
  status?: string;
  bytes?: number;
  sha256?: string;
  tags?: string[];
  created_at?: string;
}

export interface Chunk {
  id: string;
  document_id: string;
  chunk_index: number;
  content: string;
}

export interface Conversation {
  id: string;
  title?: string;
  session_id?: string;
  project_id?: string;
  status?: string;
  created_at?: string;
}

export interface Turn {
  id: string;
  turn_index: number;
  event_id?: string | null;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_name?: string | null;
  created_at?: string;
}

export interface SearchRequest {
  query: string;
  k?: number;
  include_documents?: boolean;
  include_memories?: boolean;
  rerank?: boolean;
  project_id?: string | null;
  session_id?: string | null;
  min_importance?: number;
  min_confidence?: number;
  origins?: string[];
  types?: string[];
  memory_class?: MemoryClass[];
  scopes?: Scope[];
  tags?: string[];
  max_age_days?: number;
  min_score?: number;
  mmr_lambda?: number;
  recency_half_life_days?: number;
  weight_fts?: number;
  weight_vec?: number;
  pinned_first?: boolean;
}

export interface RankedItem {
  id: string;
  content: string;
  score: number;
  kind?: "memory" | "chunk";
  memory?: Memory;
  chunk?: Chunk;
}

export interface SearchResponse {
  memories: RankedItem[];
  chunks: RankedItem[];
}

export interface ContextPackRequest extends SearchRequest {
  token_budget?: number;
  include_pinned?: boolean;
}

export interface ContextPackResponse {
  items: Array<{
    kind: "memory" | "chunk";
    id?: string;
    chunk_id?: string;
    document_id?: string;
    filename?: string;
    chunk_index?: number;
    content: string;
    score: number;
    snippet?: string;
    created_at?: string;
    pinned?: boolean;
  }>;
  tokens_used: number;
  tokens_budget: number;
  items_dropped: number;
  k_returned: number;
  generated_at: string;
}
