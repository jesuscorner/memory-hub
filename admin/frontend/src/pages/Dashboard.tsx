import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, MemoryStats } from '../api/client';

function StatCard({ label, value, sub, accent }: { label: string; value: string | number; sub?: string; accent?: string }) {
  return (
    <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-5">
      <div className={`text-3xl font-bold tabular-nums ${accent || 'text-slate-100'}`}>{value}</div>
      <div className="mt-1 text-sm font-medium text-slate-300">{label}</div>
      {sub && <div className="mt-0.5 text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

export default function Dashboard() {
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.stats()
      .then(setStats)
      .catch(e => setError(e.message));
  }, []);

  if (error) {
    return <div className="p-8 text-red-400">Failed to load statistics: {error}</div>;
  }

  if (!stats) {
    return (
      <div className="p-8">
        <div className="animate-pulse space-y-4">
          <div className="h-8 bg-slate-800 rounded w-48" />
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-24 bg-slate-800 rounded-xl" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  const total = stats.totals.total;
  const active = stats.by_status?.active ?? 0;
  const conflicts = stats.by_status?.conflict_pending ?? 0;
  const unreviewed = stats.by_truth_status?.unreviewed ?? 0;
  const verified = stats.by_truth_status?.verified ?? 0;
  const { total: emTotal, embedded } = stats.embedding_coverage ?? { total: 0, embedded: 0 };
  const embPct = emTotal > 0 ? Math.round((embedded / emTotal) * 100) : 0;

  return (
    <div className="p-8 max-w-7xl mx-auto">
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-slate-100">Dashboard</h1>
        <p className="mt-1 text-slate-400">Memory Hub overview</p>
      </div>

      {/* Main stats */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-8">
        <StatCard label="Total memories" value={total.toLocaleString()} />
        <StatCard label="Active" value={active.toLocaleString()} accent="text-emerald-400" />
        <StatCard label="Unreviewed" value={unreviewed.toLocaleString()} accent={unreviewed > 0 ? 'text-amber-400' : undefined} />
        <StatCard label="Verified" value={verified.toLocaleString()} accent="text-sky-400" />
        <StatCard label="Conflicts" value={conflicts.toLocaleString()} accent={conflicts > 0 ? 'text-red-400' : undefined} />
        <StatCard label="Embedding coverage" value={`${embPct}%`} sub={`${embedded.toLocaleString()} / ${emTotal.toLocaleString()}`} accent="text-purple-400" />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
        {/* By type */}
        <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-5">
          <h3 className="text-sm font-semibold text-slate-300 mb-4">By type</h3>
          <div className="space-y-2">
            {Object.entries(stats.by_type ?? {}).slice(0, 8).map(([type, count]) => (
              <div key={type} className="flex items-center justify-between">
                <span className="text-sm text-slate-400 capitalize">{type}</span>
                <span className="text-sm font-medium text-slate-200 tabular-nums">{(count as number).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>

        {/* By truth status */}
        <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-5">
          <h3 className="text-sm font-semibold text-slate-300 mb-4">Review status</h3>
          <div className="space-y-2">
            {Object.entries(stats.by_truth_status ?? {}).map(([ts, count]) => (
              <div key={ts} className="flex items-center justify-between">
                <span className="text-sm text-slate-400 capitalize">{ts}</span>
                <span className="text-sm font-medium text-slate-200 tabular-nums">{(count as number).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>

        {/* By origin */}
        <div className="bg-gray-900 border border-slate-700/40 rounded-xl p-5">
          <h3 className="text-sm font-semibold text-slate-300 mb-4">By origin</h3>
          <div className="space-y-2">
            {Object.entries(stats.by_origin ?? {}).map(([origin, count]) => (
              <div key={origin} className="flex items-center justify-between">
                <span className="text-sm text-slate-400 capitalize">{origin}</span>
                <span className="text-sm font-medium text-slate-200 tabular-nums">{(count as number).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Quick actions */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Link to="/review" className="bg-gray-900 hover:bg-slate-800 border border-slate-700/40 hover:border-sky-500/40 rounded-xl p-5 transition-colors group">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4" /></svg>
            </div>
            <div>
              <div className="text-sm font-medium text-slate-200 group-hover:text-sky-400 transition-colors">Review queue</div>
              <div className="text-xs text-slate-500">{unreviewed} pending memories</div>
            </div>
          </div>
        </Link>
        <Link to="/conflicts" className="bg-gray-900 hover:bg-slate-800 border border-slate-700/40 hover:border-sky-500/40 rounded-xl p-5 transition-colors group">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-red-500/10 border border-red-500/30 flex items-center justify-center text-red-400">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
            </div>
            <div>
              <div className="text-sm font-medium text-slate-200 group-hover:text-sky-400 transition-colors">Resolve conflicts</div>
              <div className="text-xs text-slate-500">{conflicts} active conflicts</div>
            </div>
          </div>
        </Link>
        <Link to="/memories" className="bg-gray-900 hover:bg-slate-800 border border-slate-700/40 hover:border-sky-500/40 rounded-xl p-5 transition-colors group">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-sky-500/10 border border-sky-500/30 flex items-center justify-center text-sky-400">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="9" ry="3" /><path strokeLinecap="round" strokeLinejoin="round" d="M21 12c0 1.657-4.03 3-9 3S3 13.657 3 12" /><path strokeLinecap="round" strokeLinejoin="round" d="M3 5v14c0 1.657 4.03 3 9 3s9-1.343 9-3V5" /></svg>
            </div>
            <div>
              <div className="text-sm font-medium text-slate-200 group-hover:text-sky-400 transition-colors">Browse memories</div>
              <div className="text-xs text-slate-500">{total.toLocaleString()} memories in total</div>
            </div>
          </div>
        </Link>
      </div>
    </div>
  );
}
