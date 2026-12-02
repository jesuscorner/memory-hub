import { sql } from '../db.ts';

interface PurgeRow {
  workspace_id: string;
  action: string;
  count: number;
}

export async function purgeRetired(_payload: unknown) {
  const result = await sql`
    SELECT * FROM retention_purge_all()
  `;
  const purged = result as unknown as PurgeRow[];

  let total = 0;
  const byWs = new Map<string, number>();
  const byAction = new Map<string, number>();

  for (const row of purged) {
    total += row.count;
    byWs.set(row.workspace_id, (byWs.get(row.workspace_id) ?? 0) + row.count);
    byAction.set(row.action, (byAction.get(row.action) ?? 0) + row.count);
  }

  const summary = {
    total_purged: total,
    by_workspace: Object.fromEntries(byWs),
    by_action: Object.fromEntries(byAction),
    workspaces_processed: byWs.size,
  };

  console.log('[purge-retired]', JSON.stringify(summary));

  await sql`
    INSERT INTO ingestion_jobs (kind, payload, scheduled_at)
    VALUES ('purge_retired', '{}'::jsonb, now() + interval '24 hours')
    ON CONFLICT DO NOTHING
  `;

  return summary;
}
