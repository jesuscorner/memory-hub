import { useEffect, useState, useCallback } from 'react';
import { api, Memory } from '../api/client';
import TruthBadge from '../components/TruthBadge';

function formatDate(s: string) {
  return new Date(s).toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
}

export default function Review() {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const LIMIT = 20;

  const load = useCallback(() => {
    setLoading(true); setError(null);
    api.listMemories({ status: 'active', truth_status: 'unreviewed', limit: LIMIT, offset, min_importance: 0 })
      .then(r => { setMemories(r.results); setTotal(r.total); })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false));
  }, [offset]);

  useEffect(() => { load(); }, [load]);

  async function review(id: string, status: string) {
    setSubmitting(id);
    try {
      await api.reviewMemory(id, { truth_status: status, review_note: notes[id] || undefined });
      setMemories(prev => prev.filter(m => m.id !== id));
      setTotal(prev => prev - 1);
    } catch (e) { setError((e as Error).message); }
    finally { setSubmitting(null); }
  }

  return (
    <div className="p-8 max-w-4xl mx-auto">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-100">Review queue</h1>
          <p className="mt-1 text-slate-400">
            {loading ? 'Loading…' : `${total.toLocaleString('en-US')} unreviewed memories`}
          </p>
        </div>
        <button onClick={load} disabled={loading}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-sm transition-colors disabled:opacity-50">
          Refresh
        </button>
      </div>

      {error && <div className="mb-4 text-red-400 bg-red-900/20 rounded-lg p-4 text-sm">{error}</div>}

      {/* Progress */}
      {!loading && total > 0 && (
        <div className="mb-6 bg-gray-900 border border-slate-700/40 rounded-xl p-4">
          <div className="flex justify-between text-xs text-slate-500 mb-2">
            <span>Showing {memories.length} of {total}</span>
            <span>{offset > 0 ? `Page ${Math.floor(offset / LIMIT) + 1}` : 'Most recent'}</span>
          </div>
          <div className="h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div className="h-full bg-sky-500/60 rounded-full transition-all" style={{ width: `${Math.min(100, (memories.length / total) * 100)}%` }} />
          </div>
        </div>
      )}

      {/* Memory cards */}
      {loading && (
        <div className="space-y-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="bg-gray-900 border border-slate-700/40 rounded-xl p-5 animate-pulse">
              <div className="h-4 bg-slate-800 rounded w-1/4 mb-3" />
              <div className="h-16 bg-slate-800 rounded mb-4" />
              <div className="h-8 bg-slate-800 rounded" />
            </div>
          ))}
        </div>
      )}

      {!loading && memories.length === 0 && (
        <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-12 text-center">
          <div className="text-4xl mb-3">✓</div>
          <div className="text-slate-300 font-medium">All reviewed</div>
          <div className="text-slate-500 text-sm mt-1">There are no memories pending review.</div>
        </div>
      )}

      <div className="space-y-4">
        {memories.map(m => (
          <div key={m.id} className="bg-gray-900 border border-slate-700/40 rounded-xl overflow-hidden">
            {/* Header */}
            <div className="px-5 pt-4 pb-3 flex items-center gap-2 flex-wrap border-b border-slate-800">
              <span className="text-xs font-medium text-slate-500 capitalize">{m.type}</span>
              <span className="text-slate-700">·</span>
              <span className="text-xs text-slate-500">{m.origin}</span>
              <span className="text-slate-700">·</span>
              <span className="text-xs text-slate-500">
                Importance: <span className="text-slate-400">{(m.importance * 100).toFixed(0)}%</span>
              </span>
              <span className="text-slate-700">·</span>
              <span className="text-xs text-slate-500">{formatDate(m.created_at)}</span>
              <TruthBadge status={m.truth_status} />
            </div>

            {/* Content */}
            <div className="px-5 py-4">
              <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-wrap">{m.content}</p>
              {m.project_id && (
                <p className="mt-2 text-xs text-slate-500">Project: {m.project_id}</p>
              )}
            </div>

            {/* Review zone */}
            <div className="px-5 pb-5 space-y-3">
              <textarea
                value={notes[m.id] || ''}
                onChange={e => setNotes(n => ({ ...n, [m.id]: e.target.value }))}
                placeholder="Review note (optional)…"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-200 placeholder-slate-600 resize-none focus:outline-none focus:border-sky-500/60 transition-colors"
                rows={2}
              />
              <div className="flex flex-wrap gap-2">
                {[
                  { v: 'verified',    l: '✓ Verified',       c: 'bg-emerald-900/40 hover:bg-emerald-800/60 text-emerald-400 border-emerald-700/40' },
                  { v: 'questionable',l: '? Questionable',   c: 'bg-amber-900/40 hover:bg-amber-800/60 text-amber-400 border-amber-700/40' },
                  { v: 'incorrect',   l: '✗ Incorrect',      c: 'bg-red-900/40 hover:bg-red-800/60 text-red-400 border-red-700/40' },
                  { v: 'outdated',    l: '⟲ Outdated',       c: 'bg-orange-900/40 hover:bg-orange-800/60 text-orange-400 border-orange-700/40' },
                ].map(({ v, l, c }) => (
                  <button key={v}
                    disabled={submitting === m.id}
                    onClick={() => review(m.id, v)}
                    className={`px-4 py-2 rounded-lg text-xs font-medium border transition-colors disabled:opacity-40 ${c}`}>
                    {submitting === m.id ? '…' : l}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Pagination */}
      {total > LIMIT && (
        <div className="mt-6 flex justify-between">
          <button disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - LIMIT))}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-400 rounded-lg text-sm disabled:opacity-30 transition-colors">
            ← Previous
          </button>
          <button disabled={offset + LIMIT >= total} onClick={() => setOffset(o => o + LIMIT)}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-400 rounded-lg text-sm disabled:opacity-30 transition-colors">
            Next →
          </button>
        </div>
      )}
    </div>
  );
}
