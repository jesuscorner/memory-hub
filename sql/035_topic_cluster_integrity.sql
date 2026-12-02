-- 035_topic_cluster_integrity.sql — topic_clusters (025) had no foreign keys
-- to tenants and workspaces, so deleting a workspace left its clusters,
-- summaries and syntheses behind with no owner. Like the other tenant data,
-- clusters now cascade from their workspace and must name an existing tenant.
-- This is a new migration rather than an edit of 025: applied migrations are
-- immutable (scripts/migrate.sh fails on checksum drift).

-- Orphans first, otherwise the constraints cannot be added.
DELETE FROM topic_clusters tc
WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = tc.workspace_id AND w.tenant_id = tc.tenant_id);

DO $$ BEGIN
  ALTER TABLE topic_clusters
    ADD CONSTRAINT topic_clusters_workspace_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE topic_clusters
    ADD CONSTRAINT topic_clusters_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
