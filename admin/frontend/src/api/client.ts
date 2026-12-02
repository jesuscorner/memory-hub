export interface MemoryUser {
  id: string;
  email: string | null;
  display_name: string | null;
  is_admin?: boolean;
}

export interface MemoryAgent {
  id: string;
  name: string | null;
  is_main: boolean | null;
  permissions?: string[];
}

export interface MemoryWorkspace {
  id: string;
  name: string;
  tenant_id: string;
  owner_id: string;
}

export interface MemoryUsageContext {
  kind: string;
  label: string;
  agents: MemoryAgent[];
}

export interface Memory {
  id: string;
  tenant_id: string;
  workspace: MemoryWorkspace | null;
  content: string;
  type: string;
  category: string | null;
  memory_class: string | null;
  scope: string;
  agent_id: string | null;
  owner_agent: MemoryAgent | null;
  status: 'active' | 'superseded' | 'conflict_pending' | 'archived' | 'deleted';
  truth_status: 'unreviewed' | 'verified' | 'questionable' | 'incorrect' | 'outdated';
  origin: string;
  who: string | null;
  generated_by_user: MemoryUser | null;
  source_id: string | null;
  source_type: string | null;
  why: string | null;
  workspace_id: string;
  project_id: string | null;
  session_id: string | null;
  expires_at: string | null;
  conflict_with: string | null;
  resolution_reason: string | null;
  superseded_by: string | null;
  confidence: number;
  importance: number;
  pinned: boolean;
  manual_override: boolean;
  embedded: boolean;
  embedding_model: string | null;
  extractor_model: string | null;
  access_count: number;
  last_accessed: string | null;
  version: number;
  vector_clock: Record<string, unknown> | null;
  relation_count: number;
  usage_context: MemoryUsageContext | null;
  tags: string[] | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reviewed_by_user: MemoryUser | null;
  review_note: string | null;
  updated_by: string | null;
  updated_by_user: MemoryUser | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryStats {
  totals: { total: number };
  by_status: Record<string, number>;
  by_truth_status: Record<string, number>;
  by_type: Record<string, number>;
  by_origin: Record<string, number>;
  embedding_coverage: { total: number; embedded: number };
}

export interface User {
  sub: string;
  email: string;
  name: string;
  preferred_username: string;
  roles: string[];
}

export interface AuditEntry {
  id: string;
  ts: string;
  action: string;
  actor_user: string | null;
  target_type: string | null;
  target_id: string | null;
  workspace_id: string | null;
  metadata: unknown;
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(`/api${path}`, {
    ...options,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });

  if (resp.status === 401) {
    window.location.href = '/login';
    throw new Error('Not authenticated');
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error((data as { error?: string }).error || `HTTP ${resp.status}`);
  return data as T;
}

export const api = {
  me: () => apiFetch<User>('/me'),

  stats: () => apiFetch<MemoryStats>('/stats'),

  listMemories: (params?: Record<string, string | number | boolean | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    }
    return apiFetch<{ total: number; limit: number; offset: number; results: Memory[] }>(
      `/memories${q.toString() ? `?${q}` : ''}`,
    );
  },

  getMemory: (id: string) => apiFetch<Memory>(`/memories/${id}`),

  patchMemory: (id: string, body: Record<string, unknown>) =>
    apiFetch<Memory>(`/memories/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  deleteMemory: (id: string, hard = false) =>
    apiFetch<void>(`/memories/${id}${hard ? '?hard=true' : ''}`, { method: 'DELETE' }),

  reviewMemory: (id: string, body: { truth_status: string; review_note?: string }) =>
    apiFetch<{ id: string; truth_status: string; reviewed_by: string }>(
      `/memories/${id}/review`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  supersedeMemory: (id: string, body: { by_id: string; reason?: string }) =>
    apiFetch<{ id: string }>(`/memories/${id}/supersede`, { method: 'POST', body: JSON.stringify(body) }),

  resolveConflict: (id: string, body: { decision: string; reason?: string }) =>
    apiFetch<{ id: string; decision: string }>(`/memories/${id}/resolve`, { method: 'POST', body: JSON.stringify(body) }),

  autoResolveConflicts: () =>
    apiFetch<{ resolved: number; skipped: number; details: { resolved: Array<{ id: string; decision: string; other_id: string }>; skipped: Array<{ id: string; reason: string }> } }>(
      '/conflicts/auto-resolve',
      { method: 'POST' },
    ),

  searchMemories: (body: { query: string; limit?: number; type?: string }) =>
    apiFetch<{ results: Array<Memory & { score: number }> }>('/memories/search', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listAudit: (params?: { workspace?: string; since?: string; limit?: number }) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) { if (v) q.set(k, String(v)); }
    return apiFetch<{ entries: AuditEntry[] }>(`/audit${q.toString() ? `?${q}` : ''}`);
  },
};
