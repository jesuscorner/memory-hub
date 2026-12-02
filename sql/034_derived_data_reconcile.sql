-- 034_derived_data_reconcile.sql — remove workspace-visible derived data that
-- the current scope rule would not produce.
--
-- Topic clusters, workspace-level summaries (agent_id NULL), entities and their
-- relations are readable by every member of a workspace. Since round 2 the
-- worker derives them only from memories with scope workspace/public that are
-- not deleted. Rows built earlier (from private or shared memories) or whose
-- sources were deleted later would otherwise stay visible: jobs skip topics
-- that already have a summary, and clustering skips workspaces with too few
-- eligible facts. derived_data_reconcile() removes them; the worker calls it
-- from its periodic jobs and this migration runs it once.
--
-- Rules (eligible memory = exists, scope IN ('workspace','public'), status <> 'deleted'):
--   * a topic cluster with any ineligible member, or no member left, is deleted
--     (members, sources and child clusters cascade);
--   * a summary with agent_id NULL that lists any ineligible or missing source
--     memory is deleted (its embedding cascades);
--   * an entity mention whose memory is ineligible or missing is deleted;
--   * an entity relation is kept only if some remaining mention source (an
--     eligible memory) mentions both entities: the extractor only creates a
--     relation between entities found in the same memory;
--   * an entity with no mention left is deleted; mention counts are recomputed;
--   * a conflict mark that links memories of different visibility groups
--     (dedup_owner, sql/031) is cleared.

CREATE OR REPLACE FUNCTION derived_data_reconcile(p_workspace_id TEXT DEFAULT NULL)
RETURNS TABLE(action TEXT, count INT)
LANGUAGE plpgsql AS $$
DECLARE n INT;
BEGIN
  DELETE FROM topic_clusters tc
  WHERE (p_workspace_id IS NULL OR tc.workspace_id = p_workspace_id)
    AND (EXISTS (SELECT 1 FROM topic_cluster_members tcm JOIN memories m ON m.id = tcm.memory_id
                 WHERE tcm.cluster_id = tc.id
                   AND (m.scope NOT IN ('workspace','public') OR m.status = 'deleted'))
         OR NOT EXISTS (SELECT 1 FROM topic_cluster_members tcm WHERE tcm.cluster_id = tc.id));
  GET DIAGNOSTICS n = ROW_COUNT; action := 'topic_clusters'; count := n; RETURN NEXT;

  DELETE FROM memory_summaries s
  WHERE s.agent_id IS NULL
    AND (p_workspace_id IS NULL OR s.workspace_id = p_workspace_id)
    AND EXISTS (SELECT 1 FROM unnest(s.source_memory_ids) AS u(id)
                LEFT JOIN memories m ON m.id = u.id
                WHERE m.id IS NULL OR m.status = 'deleted' OR m.scope NOT IN ('workspace','public'));
  GET DIAGNOSTICS n = ROW_COUNT; action := 'workspace_summaries'; count := n; RETURN NEXT;

  DELETE FROM entity_mentions em
  USING entities e
  WHERE em.entity_id = e.id
    AND (p_workspace_id IS NULL OR e.workspace_id = p_workspace_id)
    AND em.source_type = 'memory'
    AND NOT EXISTS (SELECT 1 FROM memories m
                    WHERE m.id = em.source_id AND m.status <> 'deleted'
                      AND m.scope IN ('workspace','public'));
  GET DIAGNOSTICS n = ROW_COUNT; action := 'entity_mentions'; count := n; RETURN NEXT;

  DELETE FROM entity_relations r
  USING entities e
  WHERE r.src_entity = e.id
    AND (p_workspace_id IS NULL OR e.workspace_id = p_workspace_id)
    AND NOT EXISTS (SELECT 1 FROM entity_mentions a
                    JOIN entity_mentions b ON b.source_type = a.source_type AND b.source_id = a.source_id
                    WHERE a.entity_id = r.src_entity AND b.entity_id = r.dst_entity);
  GET DIAGNOSTICS n = ROW_COUNT; action := 'entity_relations'; count := n; RETURN NEXT;

  DELETE FROM entities e
  WHERE (p_workspace_id IS NULL OR e.workspace_id = p_workspace_id)
    AND NOT EXISTS (SELECT 1 FROM entity_mentions em WHERE em.entity_id = e.id);
  GET DIAGNOSTICS n = ROW_COUNT; action := 'entities'; count := n; RETURN NEXT;

  UPDATE entities e
     SET mention_count = c.n, updated_at = now()
    FROM (SELECT em.entity_id, count(*)::int AS n FROM entity_mentions em GROUP BY em.entity_id) c
   WHERE c.entity_id = e.id AND e.mention_count <> c.n
     AND (p_workspace_id IS NULL OR e.workspace_id = p_workspace_id);

  UPDATE memories m
     SET status = 'active', conflict_with = NULL, updated_at = now()
    FROM memories o
   WHERE m.conflict_with = o.id
     AND m.status = 'conflict_pending'
     AND o.dedup_owner <> m.dedup_owner
     AND (p_workspace_id IS NULL OR m.workspace_id = p_workspace_id);
  GET DIAGNOSTICS n = ROW_COUNT; action := 'cross_visibility_conflicts'; count := n; RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION derived_data_reconcile(TEXT) FROM PUBLIC;

SELECT * FROM derived_data_reconcile();
