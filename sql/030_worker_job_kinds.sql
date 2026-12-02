-- 030_worker_job_kinds.sql — job kinds the worker schedules and handles but
-- that were never added to the job_kind enum, so the periodic scheduler failed
-- with "invalid input value for enum job_kind".
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'extract_entities';
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'build_daily_summaries';
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'build_topic_summaries';
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'build_episodes';
