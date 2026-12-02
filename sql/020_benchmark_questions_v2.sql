-- 020_benchmark_questions_v2.sql — benchmark dataset memhub_local_v2: the 25
-- v1 questions (019) in four controlled paraphrases (100 questions). v1 stays
-- the fast smoke dataset; v2 provides a larger evaluation split.

INSERT INTO benchmark_datasets (name, description, version)
VALUES (
  'memhub_local_v2',
  'Synthetic Memory Hub benchmark derived from v1 with paraphrased prompts and a larger test split.',
  '2'
)
ON CONFLICT (name) DO UPDATE
SET description = EXCLUDED.description,
    version = EXCLUDED.version,
    updated_at = now();

WITH src_ds AS (
  SELECT id FROM benchmark_datasets WHERE name = 'memhub_local_v1'
), dst_ds AS (
  SELECT id FROM benchmark_datasets WHERE name = 'memhub_local_v2'
), variants AS (
  SELECT * FROM (VALUES
    ('a', '{q}'::text),
    ('b', 'Using durable shared memory only, answer this: {q}'::text),
    ('c', 'What has the knowledge base recorded for this question: {q}'::text),
    ('d', 'Recall the relevant stored fact and answer briefly: {q}'::text)
  ) AS v(suffix, template)
)
INSERT INTO benchmark_questions (
  dataset_id,
  question_id,
  difficulty,
  question,
  should_recall,
  expected_keywords,
  expected_facts,
  forbidden_hallucinations,
  split,
  tags
)
SELECT
  (SELECT id FROM dst_ds),
  'v2_' || regexp_replace(q.question_id, '^bm_', '') || '_' || v.suffix,
  q.difficulty,
  replace(v.template, '{q}', q.question),
  q.should_recall,
  q.expected_keywords,
  q.expected_facts,
  q.forbidden_hallucinations,
  CASE
    WHEN q.split = 'train' AND v.suffix IN ('a', 'b') THEN 'train'
    ELSE 'test'
  END,
  array_cat(q.tags, ARRAY['v2', 'paraphrase_' || v.suffix])
FROM benchmark_questions q
CROSS JOIN variants v
WHERE q.dataset_id = (SELECT id FROM src_ds)
ON CONFLICT (dataset_id, question_id) DO UPDATE
SET difficulty = EXCLUDED.difficulty,
    question = EXCLUDED.question,
    should_recall = EXCLUDED.should_recall,
    expected_keywords = EXCLUDED.expected_keywords,
    expected_facts = EXCLUDED.expected_facts,
    forbidden_hallucinations = EXCLUDED.forbidden_hallucinations,
    split = EXCLUDED.split,
    tags = EXCLUDED.tags;
