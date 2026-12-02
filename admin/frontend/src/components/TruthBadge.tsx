type TruthStatus = 'unreviewed' | 'verified' | 'questionable' | 'incorrect' | 'outdated';

const config: Record<TruthStatus, { label: string; cls: string }> = {
  unreviewed:  { label: 'Unreviewed',    cls: 'bg-slate-700/50 text-slate-400 border-slate-600/50' },
  verified:    { label: 'Verified',      cls: 'bg-emerald-900/40 text-emerald-400 border-emerald-700/40' },
  questionable:{ label: 'Questionable',  cls: 'bg-amber-900/40 text-amber-400 border-amber-700/40' },
  incorrect:   { label: 'Incorrect',     cls: 'bg-red-900/40 text-red-400 border-red-700/40' },
  outdated:    { label: 'Outdated',      cls: 'bg-orange-900/40 text-orange-400 border-orange-700/40' },
};

export default function TruthBadge({ status }: { status: TruthStatus | string }) {
  const c = config[status as TruthStatus] ?? config.unreviewed;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${c.cls}`}>
      {c.label}
    </span>
  );
}
