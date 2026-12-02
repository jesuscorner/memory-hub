-- 007_tabular.sql — tabular datasets (Excel/CSV) with JSONB rows. Idempotent.
-- ============================================================================

-- A dataset groups N homogeneous rows (a yearly spreadsheet, a backtesting CSV,
-- etc.). It may reference the document it was extracted from.
CREATE TABLE IF NOT EXISTS tabular_datasets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL REFERENCES tenants(id),
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id        TEXT,
  source_document UUID REFERENCES documents(id) ON DELETE SET NULL,
  name            TEXT NOT NULL,
  description     TEXT,
  schema          JSONB NOT NULL DEFAULT '{}'::jsonb,  -- {col: {type, unit, nullable}}
  scope           memory_scope NOT NULL DEFAULT 'workspace',
  row_count       INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS tabular_datasets_ws_idx
  ON tabular_datasets (workspace_id, agent_id);

-- Individual rows as JSONB: flexible schema, GIN indexes for key/value filters
-- and aggregates with jsonb_* functions.
CREATE TABLE IF NOT EXISTS tabular_rows (
  id           BIGSERIAL PRIMARY KEY,
  dataset_id   UUID NOT NULL REFERENCES tabular_datasets(id) ON DELETE CASCADE,
  row_index    INTEGER NOT NULL,
  data         JSONB NOT NULL,
  UNIQUE (dataset_id, row_index)
);
CREATE INDEX IF NOT EXISTS tabular_rows_dataset_idx     ON tabular_rows (dataset_id, row_index);
CREATE INDEX IF NOT EXISTS tabular_rows_data_gin        ON tabular_rows USING gin (data jsonb_path_ops);
-- Expression index for numeric `_amount` (rows without it skip the index).
-- For time-series filters use `data->>'_ts'` and add a partial index per dataset
-- when needed.
CREATE INDEX IF NOT EXISTS tabular_rows_amount_expr_idx
  ON tabular_rows (dataset_id, ((data->>'_amount')::numeric))
  WHERE data ? '_amount';

-- RLS: same model as the rest of the system (workspace + scope); tightened in 029.
ALTER TABLE tabular_datasets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tabular_rows     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tabular_datasets_rw ON tabular_datasets;
CREATE POLICY tabular_datasets_rw ON tabular_datasets
  USING (
    workspace_id = current_setting('app.workspace_id', true)
    AND (
      scope IN ('workspace','shared','public')
      OR agent_id IS NULL
      OR agent_id = current_setting('app.agent_id', true)
    )
  );

DROP POLICY IF EXISTS tabular_rows_rw ON tabular_rows;
CREATE POLICY tabular_rows_rw ON tabular_rows
  USING (
    EXISTS (
      SELECT 1 FROM tabular_datasets d
      WHERE d.id = tabular_rows.dataset_id
        AND d.workspace_id = current_setting('app.workspace_id', true)
        AND (
          d.scope IN ('workspace','shared','public')
          OR d.agent_id IS NULL
          OR d.agent_id = current_setting('app.agent_id', true)
        )
    )
  );

-- Trigger keeping row_count and updated_at consistent.
CREATE OR REPLACE FUNCTION tabular_rows_after_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE tabular_datasets
       SET row_count = row_count + 1, updated_at = now()
     WHERE id = NEW.dataset_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE tabular_datasets
       SET row_count = GREATEST(row_count - 1, 0), updated_at = now()
     WHERE id = OLD.dataset_id;
  END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS tabular_rows_count_trg ON tabular_rows;
CREATE TRIGGER tabular_rows_count_trg
  AFTER INSERT OR DELETE ON tabular_rows
  FOR EACH ROW EXECUTE FUNCTION tabular_rows_after_change();
