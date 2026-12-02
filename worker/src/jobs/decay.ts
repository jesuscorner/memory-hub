// src/jobs/decay.ts — TTL + importance decay
//
// Runs housekeeping tasks:
//   1. Expires memories with expires_at <= now() (status='archived').
//   2. Decays the importance of active memories with an old last_accessed
//      (no access in 90 days → importance *= 0.95, never below 0.1).
//   3. Archives memories with importance < 0.05 and inactive > 365d.
//
// Re-enqueues itself with scheduled_at = now() + 24h.
import { sql } from "../db.ts";

export async function decay(_tx: unknown, _payload: unknown) {
  const expired = await sql`
    UPDATE memories SET status = 'archived'
    WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= now()
    RETURNING id
  `;
  const decayed = await sql`
    UPDATE memories
    SET importance = GREATEST(0.1, importance * 0.95)
    WHERE status = 'active'
      AND COALESCE(last_accessed, created_at) < now() - interval '90 days'
      AND importance > 0.1 AND NOT pinned
    RETURNING id
  `;
  const archivedLowImp = await sql`
    UPDATE memories SET status = 'archived'
    WHERE status = 'active'
      AND importance < 0.05
      AND COALESCE(last_accessed, created_at) < now() - interval '365 days'
      AND NOT pinned
    RETURNING id
  `;
  // Audit log retention: 365 days by default.
  const purgedAudit = await sql<Array<{ n: number }>>`SELECT audit_log_purge(365)::int AS n`;
  console.log(
    `[decay] expired=${expired.length} decayed=${decayed.length} archived_low=${archivedLowImp.length} audit_purged=${purgedAudit[0]?.n ?? 0}`,
  );
  // Re-enqueue for tomorrow.
  await sql`
    INSERT INTO ingestion_jobs (kind, payload, scheduled_at)
    VALUES ('decay', '{}'::jsonb, now() + interval '24 hours')
    ON CONFLICT DO NOTHING
  `;
}
