type Status = 'active' | 'superseded' | 'conflict_pending' | 'archived' | 'deleted';

const config: Record<Status, { label: string; cls: string }> = {
  active:          { label: 'Active',     cls: 'bg-emerald-900/40 text-emerald-400 border-emerald-700/40' },
  superseded:      { label: 'Superseded', cls: 'bg-slate-700/50 text-slate-400 border-slate-600/50' },
  conflict_pending:{ label: 'Conflict',   cls: 'bg-amber-900/40 text-amber-400 border-amber-700/40' },
  archived:        { label: 'Archived',   cls: 'bg-blue-900/40 text-blue-400 border-blue-700/40' },
  deleted:         { label: 'Deleted',    cls: 'bg-red-900/40 text-red-400 border-red-700/40' },
};

export default function StatusBadge({ status }: { status: Status | string }) {
  const c = config[status as Status] ?? { label: status, cls: 'bg-slate-700/50 text-slate-400 border-slate-600/50' };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${c.cls}`}>
      {c.label}
    </span>
  );
}
