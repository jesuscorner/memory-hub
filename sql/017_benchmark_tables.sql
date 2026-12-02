-- O3: Benchmark tables for Memory Hub evaluation

CREATE TABLE IF NOT EXISTS benchmark_datasets (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text NOT NULL UNIQUE,
    description text,
    version     text NOT NULL DEFAULT '1',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS benchmark_questions (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id              uuid NOT NULL REFERENCES benchmark_datasets(id) ON DELETE CASCADE,
    question_id             text NOT NULL,
    difficulty              text NOT NULL CHECK (difficulty IN ('easy','medium','hard','negative','contradiction','pii_safety')),
    question                text NOT NULL,
    should_recall           text NOT NULL,
    expected_keywords       text[] NOT NULL DEFAULT '{}',
    expected_facts          text[] NOT NULL DEFAULT '{}',
    forbidden_hallucinations text[] NOT NULL DEFAULT '{}',
    source_memory_ids       uuid[] NOT NULL DEFAULT '{}',
    split                   text NOT NULL CHECK (split IN ('train','test')),
    tags                    text[] NOT NULL DEFAULT '{}',
    created_at              timestamptz NOT NULL DEFAULT now(),
    UNIQUE(dataset_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_bq_dataset ON benchmark_questions(dataset_id);
CREATE INDEX IF NOT EXISTS idx_bq_split ON benchmark_questions(dataset_id, split);

CREATE TABLE IF NOT EXISTS benchmark_runs (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id      uuid NOT NULL REFERENCES benchmark_datasets(id),
    baseline        text NOT NULL CHECK (baseline IN ('no_memory','vector_only','bm25_only','hybrid_search','proactive_v1','oracle')),
    workspace_id    text,
    started_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz,
    total           integer NOT NULL DEFAULT 0,
    correct         integer NOT NULL DEFAULT 0,
    hallucinated    integer NOT NULL DEFAULT 0,
    abstained       integer NOT NULL DEFAULT 0,
    false_positive  integer NOT NULL DEFAULT 0,
    accuracy        real NOT NULL DEFAULT 0,
    avg_tokens      integer NOT NULL DEFAULT 0,
    avg_latency_ms  real NOT NULL DEFAULT 0,
    metadata        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_br_dataset ON benchmark_runs(dataset_id, started_at DESC);

CREATE TABLE IF NOT EXISTS benchmark_results (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id          uuid NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
    question_id     uuid NOT NULL REFERENCES benchmark_questions(id),
    correct         boolean NOT NULL DEFAULT false,
    hallucinated    boolean NOT NULL DEFAULT false,
    abstained       boolean NOT NULL DEFAULT false,
    tokens_used     integer NOT NULL DEFAULT 0,
    latency_ms      real NOT NULL DEFAULT 0,
    context_used    text,
    response        text,
    matched_keywords text[] NOT NULL DEFAULT '{}',
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bres_run ON benchmark_results(run_id);
