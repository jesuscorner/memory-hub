import { useState } from 'react';
import { api, Memory } from '../api/client';
import TruthBadge from '../components/TruthBadge';
import StatusBadge from '../components/StatusBadge';

const TYPE_OPTIONS = ['fact', 'preference', 'episodic', 'procedural', 'semantic', 'instruction', 'note'];

function ScoreBadge({ score }: { score: number }) {
  const pct = Math.round(score * 100);
  const cls = pct >= 80 ? 'text-emerald-400 border-emerald-700/40 bg-emerald-900/30'
    : pct >= 60 ? 'text-sky-400 border-sky-700/40 bg-sky-900/30'
    : 'text-slate-400 border-slate-600/40 bg-slate-800/50';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${cls}`}>
      {pct}%
    </span>
  );
}

type SearchResult = Memory & { score?: number };

export default function Search() {
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [limit, setLimit] = useState(20);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setLoading(true); setError(null); setSearched(false);
    try {
      const r = await api.searchMemories({ query: query.trim(), limit, ...(type ? { type } : {}) });
      setResults(r.results ?? []);
    } catch (e) { setError((e as Error).message); setResults([]); }
    finally { setLoading(false); setSearched(true); }
  }

  return (
    <div className="p-8 max-w-4xl mx-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-slate-100">Semantic search</h1>
        <p className="mt-1 text-slate-400">Search memories by semantic similarity</p>
      </div>

      {/* Search form */}
      <form onSubmit={handleSearch} className="bg-gray-900 border border-slate-700/40 rounded-xl p-5 mb-6">
        <div className="flex gap-3 mb-4">
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Type your query…"
            className="flex-1 bg-slate-800 border border-slate-700 text-sm text-slate-200 placeholder-slate-500 rounded-lg px-4 py-2.5 focus:outline-none focus:border-sky-500/60 transition-colors"
            autoFocus
          />
          <button type="submit" disabled={loading || !query.trim()}
            className="px-5 py-2.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors">
            {loading ? 'Searching…' : 'Search'}
          </button>
        </div>
        <div className="flex gap-3 items-center">
          <select value={type} onChange={e => setType(e.target.value)}
            className="bg-slate-800 border border-slate-700 text-sm text-slate-300 rounded-lg px-3 py-1.5 focus:outline-none focus:border-sky-500/60">
            <option value="">All types</option>
            {TYPE_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <label className="flex items-center gap-2 text-sm text-slate-400">
            Results:
            <select value={limit} onChange={e => setLimit(Number(e.target.value))}
              className="bg-slate-800 border border-slate-700 text-sm text-slate-300 rounded-lg px-2 py-1.5 focus:outline-none focus:border-sky-500/60">
              {[10, 20, 50].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
      </form>

      {error && <div className="mb-4 text-red-400 bg-red-900/20 rounded-lg p-4 text-sm">{error}</div>}

      {/* Results */}
      {searched && results.length === 0 && !loading && (
        <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-10 text-center">
          <div className="text-3xl mb-2">🔍</div>
          <div className="text-slate-400 text-sm">No results for "{query}"</div>
        </div>
      )}

      {results.length > 0 && (
        <div className="space-y-3">
          <div className="text-xs text-slate-500 mb-2">{results.length} results</div>
          {results.map((m, idx) => (
            <div key={m.id} className="bg-gray-900 border border-slate-700/40 rounded-xl p-5">
              <div className="flex items-start justify-between gap-4 mb-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs text-slate-500 font-medium">{idx + 1}.</span>
                  {m.score !== undefined && <ScoreBadge score={m.score} />}
                  <StatusBadge status={m.status} />
                  <TruthBadge status={m.truth_status} />
                  <span className="text-xs text-slate-500 capitalize">{m.type}</span>
                </div>
                <div className="text-xs text-slate-600 whitespace-nowrap">
                  {new Date(m.created_at).toLocaleDateString('en-US')}
                </div>
              </div>
              <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-wrap">{m.content}</p>
              {(m.project_id || m.workspace_id) && (
                <div className="mt-2 flex gap-3 text-xs text-slate-500">
                  {m.project_id && <span>Project: {m.project_id}</span>}
                  {m.workspace_id && <span>Workspace: {m.workspace_id}</span>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
